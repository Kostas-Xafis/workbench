// Migration primitives for data.blood. Schema SQL comes from the same
// module as the Bun and cloud servers, captured by schema.ts at build time.
#include "board.h"
#include "storage.h"
#include "schema.inc"
#include <string.h>

static gboolean migrate_decisions;
int data_open(void) {
    board.db=storage_begin();
    migrate_decisions=board.db && sqlite3_table_column_metadata(board.db,"main","items","answer_source",
        NULL,NULL,NULL,NULL,NULL)!=SQLITE_OK;
    return board.db!=NULL;
}

int data_finish(void) {
    if (storage_end()) return 1;
    board.db=NULL;
    return 0;
}

int data_count(void) { return G_N_ELEMENTS(migrations); }
int data_demo(void) { return board.demo; }

int data_upgrade(int index) {
    if (index<0 || index>=data_count()) return 0;
    const char *table=migrations[index].table;
    if (*table && sqlite3_table_column_metadata(board.db,"main",table,migrations[index].column,
                NULL,NULL,NULL,NULL,NULL)==SQLITE_OK) return 1;
    if (!db_control(migrations[index].sql)) return 0;
    if (!strcmp(table,"items") && !strcmp(migrations[index].column,"approval") &&
        sqlite3_table_column_metadata(board.db,"main",table,"decide_by",NULL,NULL,NULL,NULL,NULL)==SQLITE_OK)
        return db_control("UPDATE items SET decide_by=NULL WHERE kind='decision' AND owner='kostas' "
            "AND status IN ('todo','doing','waiting') AND answer=''");
    return 1;
}

// The refs of boards created before short identifiers were introduced,
// and of the demo, use the same alphabet as the real board.
static int fill_refs(void) {
    static const char alphabet[]="23456789abcdefghjkmnpqrstuvwxyz";
    sqlite3_stmt *rows=NULL, *update=NULL;
    int rc=sqlite3_prepare_v2(board.db,"SELECT id FROM items WHERE ref IS NULL",-1,&rows,NULL);
    if (rc==SQLITE_OK)
        rc=sqlite3_prepare_v2(board.db,"UPDATE items SET ref=? WHERE id=?",-1,&update,NULL);
    if (rc==SQLITE_OK) {
        while ((rc=sqlite3_step(rows))==SQLITE_ROW) {
            char ref[5]={0};
            int tries=0;
            do {
                for (int i=0;i<4;i++) ref[i]=alphabet[g_random_int_range(0,sizeof alphabet-1)];
                sqlite3_bind_text(update,1,ref,4,SQLITE_TRANSIENT);
                sqlite3_bind_int64(update,2,sqlite3_column_int64(rows,0));
                rc=sqlite3_step(update);
                sqlite3_reset(update);
            } while (rc==SQLITE_CONSTRAINT && ++tries<1000);
            if (rc!=SQLITE_DONE) break;
        }
    }
    sqlite3_finalize(rows);
    sqlite3_finalize(update);
    if (rc!=SQLITE_DONE) db_fail("Cannot assign item references.");
    return rc==SQLITE_DONE;
}

static char *replace(const char *text, const char *pattern, const char *with) {
    g_autoptr(GRegex) regex=g_regex_new(pattern,G_REGEX_CASELESS,0,NULL);
    return g_regex_replace_literal(regex,text,-1,0,with,0,NULL);
}

static int migrate_org(void) {
    Json *setting=one_sql("SELECT value FROM settings WHERE key='org'");
    if (!setting) return 1;
    Json *saved=json_tokener_parse(field(setting,"value"));
    g_autofree char *name=replace(json_object_is_type(saved,json_type_string)?
        json_object_get_string(saved):"","\\s+"," ");
    json_object_put(saved);
    json_object_put(setting);
    g_strstrip(name);
    if (*name && g_utf8_strlen(name,-1)<=60) {
        g_autofree char *normalized=g_utf8_normalize(name,-1,G_NORMALIZE_NFKD);
        g_autofree char *bare=replace(normalized,"[\\x{0300}-\\x{036f}]","");
        g_autofree char *lower=g_ascii_strdown(bare,-1);
        g_autofree char *slug=replace(lower,"[^a-z0-9]+","-");
        char *start=slug+(*slug=='-');
        if (strlen(start)>40) start[40]=0;
        if (g_str_has_suffix(start,"-")) start[strlen(start)-1]=0;
        if (*start && strcmp(start,"personal") &&
            run_sql("INSERT INTO orgs(slug,name,sort) SELECT ?,?,1 WHERE NOT EXISTS(SELECT 1 FROM orgs)",
                    start,name)<0) return 0;
    }
    return db_control("DELETE FROM settings WHERE key='org'");
}

// Older boards have decisions with answers but no standing ruling. Never
// promote a member's text until the owner has approved it for agent use.
static void draft(sqlite3_context *ctx,int n,sqlite3_value **args) {
    (void)n;
    const char *title=(const char *)sqlite3_value_text(args[0]);
    const char *answer=(const char *)sqlite3_value_text(args[1]);
    g_autofree char *clean=replace(title,"\\s+"," ");
    g_autofree char *q1=replace(g_strstrip(clean),"^(decide|choose|pick)\\s*(:|\\s-\\s)\\s*","");
    g_autofree char *q2=replace(q1,"^(decide|choose|pick)\\s+(whether|if|on)\\s+","Whether ");
    g_autofree char *q=replace(q2,"^(decide|choose|pick)\\s+","");
    g_autofree char *first=*q?g_utf8_strup(q,g_utf8_next_char(q)-q):g_strdup("");
    g_autofree char *question=g_strconcat(first,*q?g_utf8_next_char(q):"",NULL);
    g_autofree char *a1=replace(answer,"\\s*\\((recommended|προτείνεται)\\)","");
    g_autofree char *a2=replace(a1,"\\s+"," ");
    g_autofree char *a=replace(g_strstrip(a2),"^\\(?\\d+\\)\\s*","");
    g_autofree char *line=g_strconcat(question,*q && strchr("?;:",q[strlen(q)-1])?" ":": ",a,NULL);
    if (g_utf8_strlen(line,-1)>400) {
        *g_utf8_offset_to_pointer(line,399)=0;
        char *shortened=g_strconcat(g_strchomp(line),"…",NULL);
        sqlite3_result_text(ctx,shortened,-1,g_free);
    } else sqlite3_result_text(ctx,line,-1,SQLITE_TRANSIENT);
}

int data_legacy(void) {
    if (!fill_refs() || !migrate_org()) return 0;
    if (migrate_decisions) for (size_t n=0;n<G_N_ELEMENTS(legacy_decisions);n++)
        if (!db_control(legacy_decisions[n])) return 0;
    if (sqlite3_create_function(board.db,"draft_text",2,SQLITE_UTF8|SQLITE_DIRECTONLY,
                                NULL,draft,NULL,NULL)!=SQLITE_OK) {
        db_fail("Cannot register the ruling migration.");
        return 0;
    }
    return db_control(
        "WITH missing AS (SELECT i.*, COALESCE((SELECT at FROM notes WHERE item_id=i.id"
        " AND (text LIKE 'answer: %' OR text LIKE '% · answer: %') ORDER BY at DESC,id DESC LIMIT 1),"
        " i.updated_at) AS answered_at FROM items i WHERE trim(answer)<>'' AND member_touched=''"
        " AND kind='decision' AND answer_source='human'"
        " AND NOT EXISTS (SELECT 1 FROM rulings r WHERE r.item_id=i.id AND r.origin='answer'))"
        " INSERT INTO rulings(project,text,item_id,item_ref,question,origin,from_answer,drafted,author,created_at,updated_at)"
        " SELECT project,draft_text(title,answer),id,ref,title,'answer',answer,1,'board',answered_at,answered_at FROM missing");
}

int data_seed(void) {
    if (run_sql("INSERT INTO projects(slug,name,path,sort) VALUES('notes','Notebook',?,1)",g_get_home_dir())!=1) {
        db_fail("Cannot initialize the demo project.");
        return 0;
    }
    return db_control(
        "INSERT INTO settings(key,value) VALUES('name','\"Demo owner\"');"
        "INSERT INTO items(project,kind,title,body,owner,options,recommended) VALUES"
        "('notes','decision','When should the morning digest arrive?',"
        "'Choose the time that works best for you.','kostas','[\"Morning\",\"Evening\"]','[\"Morning\"]');"
        "INSERT INTO items(project,title) VALUES('notes','Review the inbox design');"
        "INSERT INTO notes(item_id,text) SELECT id,'created' FROM items ORDER BY id;") && fill_refs();
}
