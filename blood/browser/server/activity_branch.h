extern gboolean daily_confirmed(Json *item,Json *repo);
static Json *match_branch(Json *branches,const char *key,const char *branch) {
    EACH(branches,j) {
        Json *b=AT(branches,j);
        if (EQ(key?str(b,key):text(b),branch)) return b;
    }
    return NULL;
}
static Json *permitted(const char *why) {
    Json *out=OBJ();
    SET(out,"allowed",BOOL(!*why)); SET(out,"why",STR(why));
    return out;
}

// Completed items on a shared branch form a single merge operation. The
// merge action separately verifies current state just before dispatch.
static void inspect_branch(Json *out,Json *states,Json *groups,Json *entry,const char *refused) {
    Json *i=GET(entry,"item");
    const char *slug=field(i,"project"),*branch=field(i,"branch");
    if (!*branch) return;
    Json *repo;
    if (!json_object_object_get_ex(states,slug,&repo)) {
        repo=board.demo?NULL:repo_state(slug);
        SET(states,slug,repo);
    }
    const char *base=str(repo,"base");
    gboolean known=json_object_get_boolean(GET(repo,"ok"));
    if (*field(i,"merge_target") && !EQ(field(i,"merge_target"),base)) return;
    Json *unmerged=match_branch(GET(repo,"unmerged"),"name",branch);
    if (!unmerged) unmerged=match_branch(GET(repo,"remoteUnmerged"),"name",branch);
    gboolean exists=known && (match_branch(GET(repo,"branches"),NULL,branch) ||
        match_branch(GET(repo,"remoteBranches"),NULL,branch));
    const char *revision=field(i,"revision"),*tip=str(GET(repo,"tips"),branch);
    gboolean exact=!*revision || (strlen(revision)>=7 && !g_ascii_strncasecmp(tip,revision,strlen(revision)));
    if (known && ((!unmerged && exists && exact) || daily_confirmed(i,repo))) {
        SET(entry,"merged",BOOL(TRUE)); SET(entry,"ahead",INT(0));
        return;
    }
    gboolean lost=known && !unmerged && !exists && GET(repo,"branches");
    if (unmerged) {
        SET(entry,"merged",BOOL(FALSE)); SET(entry,"ahead",REF(GET(unmerged,"ahead")));
    }
    g_autofree char *key=g_strdup_printf("%s\n%s",slug,branch);
    Json *other=GET(groups,key);
    if (other) { PUSH(GET(other,"also"),REF(i)); return; }
    SET(groups,key,REF(entry));
    Json *tree=match_branch(GET(repo,"worktrees"),"branch",branch);
    SET(entry,"base",STR(base)); SET(entry,"also",ARR());
    SET(entry,"unknown",STR(lost?"Branch not found on this computer.":unmerged?"":"Branch state not verified."));
    SET(entry,"worktree",STR(str(tree,"path"))); SET(entry,"diff",NULL); SET(entry,"pr",NULL);
    SET(entry,"last_land",run_row(one_sql(RUN_ROWS " WHERE r.item_id=? AND r.kind='land' ORDER BY r.id DESC LIMIT 1",field(i,"id")),TRUE));
    g_autoptr(Json) busy=one_sql("SELECT 1 FROM items x WHERE x.project=? AND x.branch=? AND x.owner='agent' AND "
        "(x.status IN('todo','doing','waiting') OR (x.status='done' AND x.member_touched<>'') OR "
        "EXISTS(SELECT 1 FROM runs r WHERE r.item_id=x.id AND r.ended_at IS NULL)) LIMIT 1",slug,branch);
    SET(entry,"land",permitted(!unmerged?"No unmerged branch verified.":busy?"Finish the other work on this branch first.":refused));
    PUSH(GET(out,lost?"lost":"ready"),REF(entry));
}
