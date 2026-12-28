// Do not let an imported database opt this computer into running commands.
// Re-arm a project from a trusted local page in this process.
extern int tracker_hold(const char *project,int warn);

static gboolean in_hours(Json *prefs) {
    const char *hours=field(prefs,"agents.autopilot-hours"),*zone=field(prefs,"agents.autopilot-zone");
    if (!*hours) return TRUE;
    if (!g_regex_match_simple("^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]\\z",hours,0,0))
        return FALSE;
    g_autoptr(GTimeZone) tz=*zone?g_time_zone_new_identifier(zone):g_time_zone_new_local();
    if (!tz) return FALSE;
    g_autoptr(GDateTime) now=g_date_time_new_now(tz);
    g_autofree char *hhmm=g_date_time_format(now,"%H:%M");
    int order=strncmp(hours,hours+6,5);
    gboolean after=strncmp(hhmm,hours,5)>=0,before=strcmp(hhmm,hours+6)<0;
    return order==0 || (order<0?(after && before):(after || before));
}

static const char *auto_hold(const char *slug,Json *state,gboolean start) {
    if (!armed || !g_hash_table_contains(armed,slug))
        return "Switch autopilot on locally to resume on this computer.";
    g_autoptr(Json) prefs=catalog_preferences();
    if (!prefs || !json_object_get_boolean(GET(prefs,"agents.on"))) return "Agents are turned off in Settings.";
    if (!in_hours(prefs)) return "Waiting for autopilot hours.";
    const char *at=field(prefs,"agents.autopilot-trackers");
    if (!EQ(at,"off") && tracker_hold(slug,EQ(at,"warn"))) return "Paused by a tracker.";
    Json *run=one_sql("SELECT r.id,i.ref FROM runs r JOIN items i ON i.id=r.item_id WHERE r.project=? "
        "AND r.ended_at IS NULL ORDER BY r.id LIMIT 1",slug);
    if (run) { SET(state,"run",run); return ""; }
    // A command which exits without moving its item must not run again every tick.
    g_autoptr(Json) pick=one_sql("SELECT * FROM items i WHERE project=? AND status='todo' AND owner='agent'"
        " AND kind<>'idea' AND member_touched='' AND taken_by=''"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=i.id"
        " AND (b.status NOT IN ('done','dropped') OR b.member_touched<>''))"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.item_id WHERE l.blocker_id=i.id"
        " AND b.member_touched<>'')"
        " AND coalesce((SELECT started_from FROM runs WHERE item_id=i.id ORDER BY id DESC LIMIT 1),'')<>'autopilot'"
        " ORDER BY rank IS NULL,rank,priority,id LIMIT 1",slug);
    if (!pick) return "Nothing in Next up an agent can run.";
    if (overrides(pick,prefs)) return "Agent choice overrides need the full server.";
    g_autoptr(Json) today=usage_today(),running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    const char *why=refusal(prefs,today,NUM(GET(running,"n")));
    if (start && !*why) launch_agent(pick,NULL,TRUE);
    return why;
}
static Json *auto_state(const char *slug,gboolean enabled,gboolean start) {
    Json *state=OBJ();
    SET(state,"slug",STR(slug)); SET(state,"on",BOOL(enabled));
    const char *why=enabled?auto_hold(slug,state,start):"";
    SET(state,"why",STR(why));
    return state;
}
static Json *autopilots(void) {
    return rows_sql("SELECT slug FROM projects WHERE autopilot=1 AND archived_at IS NULL ORDER BY "
        "coalesce((SELECT max(id) FROM runs WHERE project=slug AND started_from='autopilot'),0),slug");
}
void activity_schedule(void) {
    if (!started || !armed || !g_hash_table_size(armed)) return;
    g_autoptr(Json) rows=autopilots();
    EACH(rows,k) json_object_put(auto_state(field(AT(rows,k),"slug"),TRUE,TRUE));
}
void activity_autopilot(int write) {
    if (write) {
        g_autofree char *slug=segment("/api/projects/","/autopilot");
        if (!slug || !json_object_is_type(GET(board.body,"on"),json_type_boolean)) BAD("Expected on to be a boolean.");
        gboolean enable=json_object_get_boolean(GET(board.body,"on"));
        if (enable && board.demo) return activity_refuse(403);
        Json *project=one_sql("UPDATE projects SET autopilot=? WHERE slug=? AND archived_at IS NULL RETURNING *",enable?"1":"0",slug);
        if (!project) BAD("No such project.");
        if (!armed) armed=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
        if (enable) g_hash_table_add(armed,g_strdup(slug));
        else g_hash_table_remove(armed,slug);
        Json *out=OBJ(); SET(out,"project",project); SET(out,"autopilot",auto_state(slug,enable,FALSE));
        return respond(200,out);
    }
    g_autoptr(Json) rows=autopilots();
    Json *list=ARR();
    EACH(rows,k) PUSH(list,auto_state(field(AT(rows,k),"slug"),TRUE,FALSE));
    respond(200,list);
}
