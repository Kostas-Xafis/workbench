// Reuse the packaged helper's run supervision and tracker parser. A local
// board has no cloud endpoint. An empty initial policy means no commands
// are granted approval based on an imported database.
#include "agents.c"

Json *helper_reading(char *output,GError **error) { return parse_reading(output,error); }

Json *cloud_call(const char *method,const char *path,Json *body,GError **error) {
    (void)body;
    if (!strcmp(method,"GET") && !strcmp(path,"/api/trackers")) return arr();
    if (!strcmp(method,"GET") && !strcmp(path,"/api/settings")) return obj();
    return problem(error,"This computer is using a local board.");
}

// Avoid blocking the server's event loop on a graphical approval prompt.
// The helper also rechecks the policy at launch.
int activity_approved(const char *command) {
    if (!policy_file || !command || !*command) return 0;
    g_autoptr(GMutexLocker) locked=g_mutex_locker_new(&policy_lock);
    g_autoptr(Json) policy=policy_read();
    if (!policy) return 0;
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,command,-1);
    return !contains(field(policy,"denied"),hash) && contains(field(policy,"allowed"),hash);
}

// Record a local request for "wb helper allow" without waiting for a
// graphical prompt on the board's request-processing thread.
void activity_ask(const char *command) {
    if (!policy_file || !command || !*command) return;
    g_autoptr(GMutexLocker) locked=g_mutex_locker_new(&policy_lock);
    g_autoptr(Json) policy=policy_read();
    if (!policy) return;
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,command,-1);
    Json *asked=field(policy,"asked");
    if (contains(field(policy,"denied"),hash) || contains(field(policy,"allowed"),hash) || field(asked,hash)) return;
    Json *pending=obj();
    g_autoptr(GDateTime) now=g_date_time_new_now_utc();
    g_autofree char *when=g_date_time_format_iso8601(now);
    put(pending,"at",str(when));
    put(pending,"text",str(command));
    put(pending,"what",str("the command that starts agents"));
    put(asked,hash,pending);
    policy_save(policy);
}
