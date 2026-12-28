// The same project corpus and normalized sparse vectors as src/rulings.ts.
// A matcher lives for just one request so external writes and changes in
// member scope never require invalidating a process-wide text cache.
#include <math.h>
#include "items.inc"

typedef struct {
    GHashTable *stop,*frequency,*titles;
    int docs;
} Matcher;
static void matcher_free(Matcher *m) {
    g_hash_table_unref(m->stop);
    g_hash_table_unref(m->frequency);
    g_hash_table_unref(m->titles);
    g_free(m);
}
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Matcher,matcher_free)
static char *fold_text(const char *text) {
    g_autofree char *lower=g_utf8_strdown(text,-1);
    g_autofree char *plain=g_utf8_normalize(lower,-1,G_NORMALIZE_NFD);
    g_autoptr(GString) out=g_string_new(NULL);
    for(const char *p=plain;*p;p=g_utf8_next_char(p)) {
        gunichar c=g_utf8_get_char(p);
        if(!g_unichar_ismark(c)) g_string_append_unichar(out,c==0x3c2?0x3c3:c);
    }
    return g_utf8_normalize(out->str,-1,G_NORMALIZE_NFC);
}
static GHashTable *weights(void) {
    return g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
}
static void count_word(GHashTable *v,const char *word,int weight) {
    double *n=g_hash_table_lookup(v,word);
    if(!n) {
        n=g_new0(double,1);
        g_hash_table_insert(v,g_strdup(word),n);
    }
    *n+=weight;
}
static void count_terms(Matcher *m,GHashTable *v,const char *text,int weight) {
    g_autofree char *plain=fold_text(text);
    char *start=NULL,*stem=NULL;
    int units=0;
    gboolean digits=TRUE;
    for(char *p=plain;;p=g_utf8_next_char(p)) {
        gunichar c=g_utf8_get_char(p);
        if(g_unichar_isalnum(c)) {
            if(!start) { start=p; stem=NULL; units=0; digits=TRUE; }
            if(c<48 || c>57) digits=FALSE;
            if(units>=WORD_STEM && !stem) stem=p;
            units+=c>0xffff?2:1;
            continue;
        }
        if(start && units>=3 && !digits) {
            char saved=*p;
            *p=0;
            if(!g_hash_table_contains(m->stop,start)) {
                if(stem) *stem=0;
                count_word(v,start,weight);
            }
            *p=saved;
        }
        if(!c) break;
        start=NULL;
    }
}
static Matcher *new_matcher(const char *project) {
    Matcher *m=g_new0(Matcher,1);
    m->frequency=weights();
    m->stop=g_hash_table_new(g_str_hash,g_str_equal);
    m->titles=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,(GDestroyNotify)g_hash_table_unref);
    for(size_t n=0;n<G_N_ELEMENTS(stop_words);n++) g_hash_table_add(m->stop,(void*)stop_words[n]);
    sqlite3_stmt *st=NULL;
    const char *sql="SELECT title||' '||body FROM items WHERE project=?1 UNION ALL SELECT text FROM rulings WHERE project=?1";
    if(sqlite3_prepare_v2(board.db,sql,-1,&st,NULL)!=SQLITE_OK) return m;
    sqlite3_bind_text(st,1,project,-1,SQLITE_TRANSIENT);
    while(sqlite3_step(st)==SQLITE_ROW) {
        g_autoptr(GHashTable) doc=weights();
        count_terms(m,doc,(const char*)sqlite3_column_text(st,0),1);
        GHashTableIter it; gpointer word;
        g_hash_table_iter_init(&it,doc);
        while(g_hash_table_iter_next(&it,&word,NULL)) count_word(m->frequency,word,1);
        m->docs++;
    }
    sqlite3_finalize(st);
    return m;
}
static GHashTable *vector(Matcher *m,const char *title,const char *body,int weight) {
    GHashTable *v=weights();
    count_terms(m,v,title,weight);
    if(body) count_terms(m,v,body,1);
    GHashTableIter it; gpointer word,value;
    double sum=0;
    g_hash_table_iter_init(&it,v);
    while(g_hash_table_iter_next(&it,&word,&value)) {
        double *df=g_hash_table_lookup(m->frequency,word),*tf=value;
        *tf=(1+log(*tf))*(1+log((m->docs+1.)/(1+(df?*df:0))));
        sum+=*tf * *tf;
    }
    double norm=sqrt(sum);
    g_hash_table_iter_init(&it,v);
    while(g_hash_table_iter_next(&it,NULL,&value)) *(double *)value/=norm;
    return v;
}
static double cosine(GHashTable *a,GHashTable *b) {
    if(g_hash_table_size(a)>g_hash_table_size(b)) return cosine(b,a);
    GHashTableIter it; gpointer word,value;
    double dot=0;
    g_hash_table_iter_init(&it,a);
    while(g_hash_table_iter_next(&it,&word,&value)) {
        double *other=g_hash_table_lookup(b,word);
        if(other) dot+=*(double*)value * *other;
    }
    return dot;
}
static GHashTable *title_vector(Matcher *m,const char *title) {
    GHashTable *v=g_hash_table_lookup(m->titles,title);
    if(!v) {
        v=vector(m,title,NULL,1);
        g_hash_table_insert(m->titles,g_strdup(title),v);
    }
    return v;
}
Json *items_similar(const char *item_id) {
    Json *matches=ARRAY();
    g_autoptr(Json) item=one_sql("SELECT project,title,body FROM items WHERE id=?",item_id);
    if(!item) return matches;
    const char *project=s(item,"project");
    g_autoptr(Json) rulings=rows_sql("SELECT * FROM rulings WHERE project=? AND retired_at IS NULL ORDER BY updated_at DESC,id DESC",project);
    if(!LEN(rulings)) return matches;
    g_autoptr(Matcher) m=new_matcher(project);
    g_autoptr(GHashTable) whole=vector(m,s(item,"title"),s(item,"body"),2);
    GHashTable *head=title_vector(m,s(item,"title"));
    Json *top[3]={0};
    double scores[3]={0};
    for(size_t n=0;n<LEN(rulings);n++) {
        Json *r=AT(rulings,n);
        g_autoptr(GHashTable) line=vector(m,s(r,"text"),s(r,"question"),1);
        g_autoptr(Json) src=GET(r,"item_id")?one_sql("SELECT title,body FROM items WHERE id=?",s(r,"item_id")):NULL;
        g_autoptr(GHashTable) asked=src?vector(m,s(src,"title"),s(src,"body"),2):NULL;
        double score=.6*cosine(head,line)+.4*cosine(whole,asked?asked:line);
        if(score<RULING_THRESHOLD) continue;
        score=round(score*1000)/1000;
        for(int j=0;j<3;j++) if(score>scores[j]) {
            for(int k=2;k>j;k--) { top[k]=top[k-1]; scores[k]=scores[k-1]; }
            top[j]=r; scores[j]=score; break;
        }
    }
    for(int j=0;j<3 && top[j];j++) {
        Json *match=NEW();
        PUT(match,"ruling",REF(top[j])); PUT(match,"score",json_object_new_double(scores[j]));
        ADD(matches,match);
    }
    return matches;
}
