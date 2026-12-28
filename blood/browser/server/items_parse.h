// Markdown in a check is plain text. Numbered lists may have headings,
// nested code and multiple paragraphs. Keep character offsets in the
// original UTF-8 bytes and measure indentation in four-space tabs.
typedef struct {
    char *raw,*plain;
    const char *content,*after;
    int indent;
    gboolean heading,bullet,fence,label;
    const char *section;
    char *rest;
} CheckLine;

static char *first_words(const char *text,int n) {
    g_autofree char *links=replace_all(text,"\\[([^\\]]*)\\]\\([^)]*\\)","\\1");
    g_autofree char *unmarked=replace_all(links,"[\x60*_]+","");
    g_autofree char *single=replace_all(unmarked,"\\s+"," ");
    g_strstrip(single);
    char *p=single;
    while(n-->0) {
        char *space=strchr(p,' ');
        if(!space) return g_strdup(single);
        p=space+1;
    }
    p[-1]=0;
    return g_strconcat(single,"…",NULL);
}
static int indentation(const char *p) {
    int width=0;
    while(*p==' ' || *p=='\t') width+=*p++=='\t'?4:1;
    return width;
}
static void check_line(CheckLine *line,char *raw,GRegex *marker) {
    line->raw=raw;
    line->indent=indentation(raw);
    const char *p=raw+strspn(raw," \t");
    line->content=p;
    line->fence=g_str_has_prefix(p,"\x60\x60\x60");
    line->bullet=(*p && strchr("-*+",*p) && g_ascii_isspace(p[1]));
    if(p-raw<=3) {
        size_t digits=strspn(p,"0123456789"),hashes=strspn(p,"#");
        if(digits && (p[digits]=='.'||p[digits]==')') && g_ascii_isspace(p[digits+1])) {
            line->after=p+digits+1;
            return;
        }
        if(hashes && hashes<=6 && g_ascii_isspace(p[hashes])) {
            line->heading=TRUE;
            p+=hashes;
        }
    }
    if(!*p || line->bullet || line->fence) return;
    g_autofree char *clean=trim(p);
    line->label=line->heading || g_regex_match_simple("^(?:\\*\\*[^*]+\\*\\*|__[^_]+__):?$",clean,0,0);
    if(!line->label && line->indent>1) return;
    line->plain=replace_all(clean,"\\*\\*|__","");
    g_autoptr(GMatchInfo) m=NULL;
    if(line->indent<=1 && g_regex_match(marker,line->plain,0,&m)) {
        g_autofree char *which=g_match_info_fetch(m,1);
        line->section=!g_ascii_strcasecmp(which,"right")?"right":"wrong";
        line->rest=g_match_info_fetch(m,2);
        g_strstrip(line->rest);
    }
    if(g_str_has_suffix(line->plain,":")) line->plain[strlen(line->plain)-1]=0;
    else if(g_str_has_suffix(line->plain,"：")) line->plain[strlen(line->plain)-3]=0;
    g_strstrip(line->plain);
}
static int nonblank(CheckLine *lines,int n,int from) {
    while(from<n && !*lines[from].content) from++;
    return from;
}
static char *dedented(CheckLine *lines,int from,int end,const char *prefix) {
    int common=*prefix?0:G_MAXINT;
    for(int k=from;k<end;k++) if(*lines[k].content) common=MIN(common,lines[k].indent);
    g_autoptr(GString) text=g_string_new(prefix);
    for(int k=from;k<end;k++) {
        CheckLine *line=lines+k;
        if(text->len) g_string_append_c(text,'\n');
        for(int p=common;p<line->indent;p++) g_string_append_c(text,' ');
        for(const char *s=line->content;*s;s++) {
            if(*s=='\t') g_string_append(text,"    ");
            else g_string_append_c(text,*s);
        }
    }
    return trim(text->str);
}
static Json *parse_check(Json *i) {
    Json *state=NEW(),*steps=ARRAY();
    PUT(state,"steps",steps); PUT(state,"right",STR("")); PUT(state,"wrong",STR(""));
    g_autofree char *body=replace_all(s(i,"body"),"\r","");
    g_auto(GStrv) raw=g_strsplit(body,"\n",-1);
    int n=g_strv_length(raw);
    g_autofree CheckLine *lines=g_new0(CheckLine,n);
    g_autoptr(GRegex) marker=g_regex_new("^(?:what\\s+)?(right|wrong)(?:\\s+(?:looks?\\s+)?like)?\\s*(?::\\s*(.*))?$",G_REGEX_CASELESS,0,NULL);
    for(int j=0;j<n;j++) check_line(lines+j,raw[j],marker);
    gboolean fence=FALSE,in_list=FALSE;
    const char *group="",*label="";
    int lists=0;
    for(int j=0;j<n;) {
        CheckLine *line=lines+j++;
        if(line->fence) fence=!fence;
        if(fence) continue;
        int from=j;
        if(line->section) {
            for(;j<n;j++) {
                CheckLine *l=lines+j;
                if(l->heading || l->section || l->after) break;
                if(!*l->content) {
                    int next=nonblank(lines,n,j);
                    if(next>=n || ((*line->rest || j>from) && !lines[next].indent && !lines[next].bullet)) break;
                    if(!*line->rest && j==from) from++;
                }
            }
            g_autofree char *text=dedented(lines,from,j,line->rest);
            const char *old=s(state,line->section);
            g_autofree char *both=g_strconcat(old,*old?"\n\n":"",text,NULL);
            PUT(state,line->section,STR(both));
            in_list=FALSE;
        } else if(line->after) {
            if(!in_list) { lists++; group=label; }
            in_list=TRUE;
            gboolean code=FALSE;
            for(;j<n;j++) {
                CheckLine *l=lines+j;
                if(l->fence) code=!code;
                if(code || l->fence) continue;
                if(!*l->content) {
                    int next=nonblank(lines,n,j);
                    if(next<n && (lines[next].indent>line->indent ||
                        (lines[next].after && lines[next].indent==line->indent))) continue;
                    break;
                }
                if(l->indent>line->indent) continue;
                if(l->after || l->heading || l->section || *l->content=='>' || l->bullet || !*lines[j-1].content) break;
            }
            g_autofree char *title=trim(line->after),*detail=dedented(lines,from,j,"");
            Json *step=NEW();
            PUT(step,"n",NUM(LEN(steps)+1)); PUT(step,"title",STR(title)); PUT(step,"detail",STR(detail));
            if(*group) PUT(step,"group",STR(group));
            ADD(steps,step);
        } else if(*line->content) {
            if(line->label) label=line->plain;
            in_list=FALSE;
        } else if(in_list) {
            int next=nonblank(lines,n,j);
            if(next<n && !lines[next].after) in_list=FALSE;
        }
    }
    if(lists<2) for(size_t j=0;j<LEN(steps);j++) DROP(AT(steps,j),"group");
    if(!LEN(steps)) {
        g_autofree char *title=trim(s(i,"title")),*detail=trim(s(i,"body"));
        Json *step=NEW();
        PUT(step,"n",NUM(1)); PUT(step,"title",STR(*title?title:"The check")); PUT(step,"detail",STR(detail));
        ADD(steps,step);
    }
    for(int j=0;j<n;j++) { g_free(lines[j].plain); g_free(lines[j].rest); }
    return state;
}
