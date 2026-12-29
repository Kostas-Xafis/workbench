// The MCP adapter has already resolved references to numeric ids. Do all
// related changes inside the same transaction as the original item mutation.
static void wait_for(const char *id,const char *target) {
    if(EQ(id,target)) { fail("An item can't wait on itself"); return; }
    g_autoptr(Json) waiter=one_sql("SELECT * FROM items WHERE id=? AND status IN " OPEN,id);
    g_autoptr(Json) t=one_sql("SELECT ref FROM items WHERE id=? AND status IN " OPEN " AND answer=''",target);
    if(!waiter || !t) { fail("Both items must be open and the blocker unanswered"); return; }
    g_autoptr(Json) chain=one_sql("WITH RECURSIVE chain(id) AS (SELECT blocker_id FROM item_links WHERE item_id=? "
        "UNION SELECT l.blocker_id FROM item_links l JOIN chain c ON l.item_id=c.id) SELECT count(*) n FROM chain WHERE id=CAST(? AS INTEGER)",target,id);
    if(!chain) { db_fail(); return; }
    if(json_object_get_int(GET(chain,"n"))) { fail("The items would wait on each other"); return; }
    g_autoptr(Json) patch=NEW();
    PUT(patch,"status",STR("waiting")); update(waiter,patch);
    if(req.failed) return;
    APPLY("INSERT OR IGNORE INTO item_links(item_id,blocker_id) VALUES(?,?)",id,target);
}
static void waits_note(const char *id) {
    g_autoptr(Json) links=rows_sql("SELECT 'wb-'||i.ref||CASE WHEN i.project=w.project THEN ' ('||i.title||')' ELSE '' END description "
        "FROM item_links l JOIN items i ON i.id=l.blocker_id JOIN items w ON w.id=l.item_id WHERE w.id=? ORDER BY l.created_at,i.id",id);
    g_autoptr(GString) line=g_string_new("Waits on ");
    for(size_t n=0;n<LEN(links);n++) {
        if(n) g_string_append(line,", ");
        g_string_append(line,s(AT(links,n),"description"));
    }
    if(LEN(links)) note(id,req.author,line->str);
}
static void mcp_fields(const char *id) {
    const char *keys[]={"not_waiting_on","waits_on","blocks","images"};
    for(int k=0;k<4 && !req.failed;k++) {
        Json *list=GET(board.body,keys[k]);
        if(!list) continue;
        if(!json_object_is_type(list,json_type_array)) { fail("Expected a list"); return; }
        g_autoptr(GString) removed=g_string_new(NULL);
        for(size_t n=0;n<LEN(list) && !req.failed;n++) {
            Json *v=AT(list,n);
            if(k==3) {
                if(!json_object_is_type(v,json_type_object)) { fail("Expected an image"); return; }
                insert_image(id,s(v,"caption"),v);
                continue;
            }
            if(!json_object_is_type(v,json_type_int)) { fail("Expected an item id"); return; }
            const char *target=json_object_get_string(v);
            if(k==0) {
                int count=run_sql("DELETE FROM item_links WHERE item_id=? AND blocker_id=?",id,target);
                if(count<0) { db_fail(); return; }
                if(count) {
                    g_autoptr(Json) row=one_sql("SELECT ref FROM items WHERE id=?",target);
                    g_string_append_printf(removed,"%swb-%s",removed->len?", ":"No longer waits on ",s(row,"ref"));
                }
            } else if(k==1) wait_for(id,target);
            else {
                g_autoptr(Json) w=one_sql("SELECT * FROM items WHERE id=?",target);
                if(!w || !guard_agent(w,"waiting",FALSE)) return;
                wait_for(target,id); if(!req.failed) waits_note(target);
            }
        }
        if(removed->len) note(id,req.author,removed->str);
        if(k==1 && LEN(list) && !req.failed) waits_note(id);
    }
}
