// Do not let an imported database opt this computer into running commands.
// Consent stays on the computer and follows only this board and folder.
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

static gboolean consent(const char *slug,int set) {
    g_autoptr(Json) p=one_sql("SELECT coalesce((SELECT path FROM project_folders WHERE device='' AND project=p.slug),"
        "p.path) AS path FROM projects p WHERE slug=?",slug);
    return p && activity_consent(slug,field(p,"path"),set);
}

static const char *auto_hold(const char *slug,Json *state,gboolean start) {
    if (!consent(slug,-1))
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
        " AND kind<>'idea' AND member_touched='' AND (taken_by IN ('','kostas') OR max(updated_at,coalesce(taken_at,''),coalesce(alive_at,''))<=datetime('now','-3 days'))"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=i.id"
        " AND ((b.status NOT IN ('done','dropped') AND b.answer='') OR b.member_touched<>''))"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.item_id WHERE l.blocker_id=i.id"
        " AND b.member_touched<>'')"
        " AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=(SELECT max(id) FROM runs WHERE item_id=i.id)"
        " AND r.started_from='autopilot' AND (r.status IN ('failed','stopped') OR i.updated_at<=r.ended_at))"
        " ORDER BY rank IS NULL,rank,priority,id LIMIT 1",slug);
    if (!pick) return "Nothing in Next up an agent can run.";
    g_autoptr(Json) today=usage_today(),running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    const char *why=refusal(prefs,today,NUM(GET(running,"n")));
    if (start && !*why) return start_agent(pick,(Launch){.automatic="autopilot"});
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
// A settings change acts as the lower time bound. A process restart or
// toggling the switch must not replay old work or create duplicate runs.
void activity_unblocked(void) {
    if (!started) return;
    g_autoptr(Json) enabled=one_sql("SELECT 1 yes FROM settings WHERE key='agents.unblocked' AND json_extract(value,'$')='send'");
    if (!enabled) return;
    g_autoptr(Json) rows=rows_sql("SELECT i.* FROM items i JOIN notes n ON n.item_id=i.id"
        " WHERE n.author='workbench' AND n.text LIKE 'Unblocked:%' AND i.owner='agent' AND i.status='todo'"
        " AND i.member_touched='' AND n.at>=datetime('now','-1 day') AND n.at>=coalesce((SELECT max(updated_at)"
        " FROM settings WHERE key IN ('agents.on','agents.unblocked')), '')"
        " AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.item_id=i.id AND r.started_at>=n.at AND r.kind<>'explain')"
        " GROUP BY i.id ORDER BY min(n.id)");
    EACH(rows,k) start_agent(AT(rows,k),(Launch){.automatic="unblocked"});
}
void activity_schedule(void) {
    if (!started) return;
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
        if (!consent(slug,enable) && enable) {
            run_sql("UPDATE projects SET autopilot=0 WHERE slug=?",slug);
            json_object_put(project);
            FAIL("Could not save local approval for this project.");
        }
        if (enable) activity_schedule();
        Json *out=OBJ(); SET(out,"project",project); SET(out,"autopilot",auto_state(slug,enable,FALSE));
        return respond(200,out);
    }
    g_autoptr(Json) rows=autopilots();
    Json *list=ARR();
    EACH(rows,k) PUSH(list,auto_state(field(AT(rows,k),"slug"),TRUE,FALSE));
    respond(200,list);
}
