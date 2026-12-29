// Disposable fixtures only. No installed agent, personal policy, tracker,
// desktop, cloud account or service manager participates in these tests.
#include "agents.c"

const char *helper_db, *helper_name = "fixture";
static Json *last;
static guint sends;
static gboolean offline;

char *local_path(const char *s) { return g_strdup(s); }
char *board_path(const char *s) { return g_strdup(s); }
void helper_send(Json *msg) {
    json_object_put(last);
    last = msg;
    sends++;
}

#define MOCK_CMD "./mock-agent -p \"$WB_PROMPT\" --output-format stream-json --permission-mode auto -w --session-id \"$WB_SESSION\""
#define TRACKER_CMD "./mock-tracker"
static Json *tracker(const char *kind) {
    Json *t = obj();
    put(t,"id",num(17));
    put(t,"project",str("sample"));
    put(t,"name",str("usage"));
    put(t,"kind",str(kind));
    if (!strcmp(kind,"command")) put(t,"command",str(TRACKER_CMD));
    else put(t,"options",parse("{\"account\":\"example\"}"));
    return t;
}

Json *cloud_call(const char *method, const char *path, Json *body, GError **err) {
    g_assert_cmpstr(method,==,"GET");
    if (offline) return problem(err,"No connection.");
    if (!strcmp(path,"/api/trackers")) {
        Json *a = arr();
        add(a,tracker("command"));
        add(a,tracker("github-actions"));
        add(a,tracker("eas-builds"));
        return a;
    }
    g_assert_cmpstr(path,==,"/api/settings");
    Json *settings = obj();
    put(settings,"agents.command",str(MOCK_CMD));
    put(settings,"agents.continue-command",str("./mock-stop"));
    return settings;
}

static void executable(const char *name, const char *s) {
    g_assert_true(g_file_set_contents(name,s,-1,NULL));
    g_assert_cmpint(g_chmod(name,0700),==,0);
}

static Json *spec(int id, const char *command) {
    Json *p = obj(), *vars = obj();
    g_autofree char *tag = g_strdup_printf("wb-run-0123456789-%d-1a2b3c",id);
    put(p,"id",num(id));
    put(p,"tag",str(tag));
    put(p,"command",str(command));
    put(p,"cwd",str(g_get_home_dir()));
    put(p,"vars",vars);
    put(vars,"WB_PROMPT",str("first"));
    put(vars,"WB_SESSION",str("fake-session"));
    put(vars,"WB_UNTRUSTED",str("forbidden"));
    put(vars,"PATH",str("/invalid"));
    put(vars,"BASH_ENV",str("/invalid"));
    return p;
}

static Json *job(const char *kind, Json *args) {
    g_autoptr(GError) error = NULL;
    Json *v = agent_job(kind,args,&error);
    g_assert_no_error(error);
    g_assert_nonnull(v);
    return v;
}

static void refused(const char *kind, Json *args) {
    g_autoptr(GError) error = NULL;
    g_assert_null(agent_job(kind,args,&error));
    g_assert_nonnull(error);
}

static void commands(void) {
    g_autoptr(Json) utf8 = strict_policy("{\"asked\":{\"note\":\"Ελληνικά 🔄\"}}");
    g_assert_cmpstr(text(field(utf8,"asked"),"note"),==,"Ελληνικά 🔄");
    g_assert_null(strict_policy("{\"allowed\":[],}"));
    g_autoptr(Json) v = spec(1,"./mock-agent --model sonnet --effort high -p \"$WB_PROMPT\" "
        "--output-format stream-json --permission-mode plan -w --session-id \"$WB_SESSION\" "
        "--permission-prompt-tool mcp__wb__permission --input-format stream-json --replay-user-messages");
    put(v,"base",str(MOCK_CMD));
    put(v,"choices",parse("{\"model\":\"sonnet\",\"effort\":\"high\",\"mode\":\"plan\"}"));
    put(v,"live",parse("{\"ask\":true,\"tell\":true}"));
    g_assert_cmpstr(approval_text(v),==,MOCK_CMD);
    json_object_object_del(v,"choices");
    json_object_object_del(v,"live");
    put(v,"command",str("./mock-agent --resume \"$WB_RESUME\" -p \"$WB_PROMPT\" --output-format stream-json --permission-mode auto"));
    g_assert_cmpstr(approval_text(v),==,MOCK_CMD);
    put(v,"command",str("./mock-agent -p \"$WB_PROMPT\" --output-format stream-json --permission-mode auto --session-id \"$WB_SESSION\""));
    g_assert_cmpstr(approval_text(v),==,MOCK_CMD);
    put(v,"command",str("./mock-agent -p \"$WB_PROMPT\" --output-format stream-json --permission-mode bypassPermissions -w --session-id \"$WB_SESSION\""));
    put(v,"choices",parse("{\"mode\":\"bypassPermissions\"}"));
    g_assert_cmpstr(approval_text(v),!=,MOCK_CMD);
    refused("run",v);
    put(v,"command",str(MOCK_CMD "; touch forbidden"));
    json_object_object_del(v,"choices");
    refused("run",v);
    g_assert_false(g_file_test("forbidden",G_FILE_TEST_EXISTS));
    g_autoptr(Json) policy = policy_read();
    g_assert_cmpint(json_object_object_length(field(policy,"asked")),==,2);
    struct stat st;
    g_assert_cmpint(stat(policy_file,&st),==,0);
    g_assert_cmpuint(st.st_mode & 0777,==,0600);
    put(v,"tag",str("../outside"));
    put(v,"command",str(MOCK_CMD));
    refused("run",v);
    put(v,"command",str("mock-version --known --unknown"));
    g_autoptr(Json) test = job("test",v);
    g_assert_cmpstr(text(test,"version"),==,"v1");
    g_assert_cmpuint(len(field(test,"unknown")),==,1);
    g_assert_cmpstr(string(at(field(test,"unknown"),0)),==,"--unknown");
    put(v,"command",str("mock-version; touch forbidden"));
    g_autoptr(Json) no = job("test",v);
    g_assert_false(flag(no,"ok"));
    g_assert_false(g_file_test("forbidden",G_FILE_TEST_EXISTS));
    g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,"./mock-denied",-1);
    add(field(policy,"denied"),str(hash));
    g_assert_true(policy_save(policy));
    g_autoptr(Json) denied = spec(73,"./mock-denied");
    refused("run",denied);
    g_autoptr(Json) updated = policy_read();
    g_assert_null(field(field(updated,"asked"),hash));
}

static void readings(void) {
    g_autoptr(Json) p = obj();
    put(p,"folder",str(g_get_home_dir()));
    put(p,"tracker",tracker("command"));
    g_autoptr(Json) value = job("tracker",p);
    Json *meters = field(value,"meters");
    g_assert_cmpuint(len(meters),==,2);
    g_assert_cmpstr(text(at(meters,0),"label"),==,"Android");
    g_assert_cmpfloat(json_object_get_double(field(at(meters,0),"value")),==,12.);
    g_assert_cmpfloat(json_object_get_double(field(at(meters,0),"max")),==,15.);
    g_assert_cmpstr(text(at(meters,1),"text"),==,"Ready");
    put(field(p,"tracker"),"command",str("touch forbidden"));
    refused("tracker",p);
    g_assert_false(g_file_test("forbidden",G_FILE_TEST_EXISTS));
    char out[] = "{\"meters\":[{\"left\":2,\"limit\":4}],\"note\":\"OK\"}";
    g_autoptr(Json) json_meter = parse_reading(out,NULL);
    g_assert_cmpfloat(json_object_get_double(field(at(field(json_meter,"meters"),0),"value")),==,2.);
    put(p,"tracker",tracker("github-actions"));
    g_autoptr(Json) gh = job("tracker",p);
    g_assert_cmpfloat(json_object_get_double(field(at(field(gh,"meters"),0),"value")),==,100.);
    put(p,"tracker",tracker("eas-builds"));
    g_autoptr(Json) eas = job("tracker",p);
    g_assert_cmpstr(text(at(field(eas,"meters"),0),"label"),==,"Android");
    g_assert_cmpstr(text(eas,"note"),==,"Free plan · example");
}

static void await_update(const char *type) {
    gint64 end = g_get_monotonic_time()+4*G_TIME_SPAN_SECOND;
    guint previous = sends;
    do {
        g_usleep(20000);
        agents_follow();
        if (sends > previous && !strcmp(text(last,"t"),type)) return;
    } while (g_get_monotonic_time()<end);
    g_error("No %s update, last seen %s",type,json(last));
}

static void acknowledge(gint64 id) {
    g_autoptr(Json) ack = run_notice("ack",id);
    agents_message(ack);
    g_assert_false(g_hash_table_contains(runs,&id));
}

static void agent_io(void) {
    g_autoptr(Json) run = spec(17,MOCK_CMD " --input-format stream-json --replay-user-messages");
    put(run,"base",str(MOCK_CMD));
    put(run,"live",parse("{\"tell\":true}"));
    g_autoptr(Json) result = job("run",run);
    g_assert_cmpint(integer(result,"pid"),>,1);
    refused("run",run);
    await_update("run");
    g_autoptr(Json) tell = obj();
    put(tell,"id",num(17));
    put(tell,"text",str("second\n{\"type\":\"control_request\"}"));
    g_autoptr(Json) sent = job("tell",tell);
    g_assert_cmpstr(string(sent),==,"sent");
    await_update("ended");
    g_assert_cmpint(integer(last,"code"),==,0);
    Json *live = field(last,"live");
    g_assert_cmpstr(text(live,"session"),==,"fake");
    g_assert_cmpstr(text(live,"result"),==,"all done");
    g_assert_cmpint(integer(field(live,"refused"),"Edit"),==,1);
    g_assert_cmpfloat(json_object_get_double(field(live,"cost")),==,0.03);
    g_assert_cmpstr(text(at(field(live,"events"),0),"kind"),==,"start");
    g_assert_cmpstr(text(at(field(live,"events"),1),"kind"),==,"tool");
    g_assert_cmpstr(text(at(field(live,"events"),2),"kind"),==,"error");
    g_assert_cmpstr(text(at(field(live,"events"),3),"kind"),==,"result");
    g_autofree char *line = NULL;
    g_assert_true(g_file_get_contents("received",&line,NULL,NULL));
    g_autoptr(Json) message = parse(line);
    g_assert_cmpstr(text(message,"type"),==,"user");
    g_assert_cmpstr(text(field(message,"message"),"content"),==,text(tell,"text"));
    guint old = sends;
    agents_follow();
    g_assert_cmpuint(sends,==,old+1);
    g_assert_cmpstr(text(last,"t"),==,"ended");
    acknowledge(17);
    g_autoptr(Json) gone = job("tell",tell);
    g_assert_cmpstr(string(gone),==,"gone");
}

static void stop_and_adopt(void) {
    g_autoptr(Json) payload = spec(41,"./mock-stop");
    g_autoptr(Json) result = job("run",payload);
    gint64 id = 41;
    GPid pid = integer(result,"pid");
    g_assert_cmpint(pid,>,1);
    await_update("run");
    g_hash_table_remove(runs,&id);
    g_autoptr(Json) welcome = parse("{\"t\":\"welcome\",\"orphans\":[]}");
    put(payload,"pid",num(pid));
    add(field(welcome,"orphans"),ref(payload));
    agents_message(welcome);
    g_assert_cmpstr(text(last,"t"),==,"adopt");
    g_autoptr(Json) stopped = job("stop",payload);
    g_assert_true(flag(stopped,"ok"));
    g_assert_cmpstr(text(last,"t"),==,"ended");
    waitpid(pid,NULL,0); // mock adoption is in-process
    acknowledge(id);
}

static void stop_after_restart(void) {
    g_autoptr(Json) payload = spec(42,"./mock-stop");
    g_autoptr(Json) result = job("run",payload);
    gint64 id = 42;
    GPid pid = integer(result,"pid");
    g_assert_cmpint(pid,>,1);
    await_update("run");
    g_hash_table_remove(runs,&id);
    g_autoptr(Json) welcome = parse("{\"t\":\"welcome\",\"runs\":[]}");
    // The connection dropped before the board learned the child's PID.
    put(payload,"status",str("stopped"));
    add(field(welcome,"runs"),ref(payload));
    agents_message(welcome);
    g_assert_cmpstr(text(last,"t"),==,"ended");
    int status;
    g_assert_cmpint(waitpid(pid,&status,0),==,pid);
    g_assert_true(WIFSIGNALED(status));
    acknowledge(id);
}

static void partial_logs(void) {
    g_autoptr(Run) r = new_run(16,"wb-run-0123456789-16-113344");
    const char *content = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Δοκιμή\"}]}}\n";
    g_assert_true(g_file_set_contents(r->log,content,strstr(content,"Δ")-content+1,NULL));
    read_log(r);
    g_assert_cmpint(r->seq,==,0);
    g_assert_true(g_file_set_contents(r->log,content,-1,NULL));
    read_log(r);
    g_assert_cmpint(r->seq,==,1);
    g_assert_cmpstr(string(at(field(r->live,"lines"),0)),==,"Δοκιμή");
    g_assert_true(g_file_set_contents(r->log,"changed\nlast",-1,NULL));
    read_log(r);
    g_assert_cmpstr(string(at(field(r->live,"lines"),0)),==,"changed");
    g_autoptr(Json) end = follow(r);
    g_assert_cmpstr(string(at(field(field(end,"live"),"lines"),1)),==,"last");
    g_assert_cmpstr(text(end,"t"),==,"ended");
    unlink(r->log);
}

static void resume_directory(void) {
    const char *session = "5c8866ec-1454-46aa-9687-2e98ca36a217";
    g_autofree char *cwd = g_build_filename(g_get_home_dir(),"checkout",NULL);
    g_autofree char *project = g_build_filename(g_get_home_dir(),".claude","projects","fixture",NULL);
    g_assert_cmpint(g_mkdir(cwd,0700),==,0);
    g_assert_cmpint(g_mkdir_with_parents(project,0700),==,0);
    g_autofree char *file = g_strdup_printf("%s/%s.jsonl",project,session);
    g_autoptr(Json) transcript = obj();
    put(transcript,"cwd",str(cwd));
    g_assert_true(g_file_set_contents(file,json(transcript),-1,NULL));
    g_autoptr(Json) payload = spec(27,MOCK_CMD);
    put(payload,"folder",str(g_get_home_dir()));
    put(payload,"resume",str(session));
    g_autofree char *here = run_cwd(payload);
    g_assert_cmpstr(here,==,cwd);
    g_assert_cmpint(rmdir(cwd),==,0);
    g_autofree char *fallback = run_cwd(payload);
    g_assert_cmpstr(fallback,==,g_get_home_dir());
    put(payload,"cwd",str(cwd));
    g_autofree char *missing = run_cwd(payload);
    g_assert_null(missing);
    g_assert_null(resume_cwd("../outside"));
}

static void bounded_wire(void) {
    g_autoptr(Run) r = new_run(2,"wb-run-0123456789-2-abcdef");
    g_autofree char *big = g_strnfill(6000,'x');
    for (int i=0; i<600; i++) { event(r,"text",big); push(r,big); }
    g_autoptr(Json) packet = wire(r,TRUE);
    g_assert_cmpuint(strlen(json(packet)),<=,WIRE_MAX);
    g_assert_cmpuint(len(field(r->live,"events")),==,500);
    g_assert_cmpuint(len(field(r->live,"lines")),==,200);
    g_assert_cmpint(integer(at(field(packet,"events"),len(field(packet,"events"))-1),"n"),==,600);
}

int main(void) {
    alarm(30);
    signal(SIGPIPE,SIG_IGN);
    g_autofree char *root = g_dir_make_tmp("wb-mock-run-XXXXXX",NULL);
    g_assert_nonnull(root);
    g_assert_cmpint(chdir(root),==,0);
    clearenv();
    g_setenv("HOME",root,TRUE);
    g_assert_cmpstr(g_get_home_dir(),==,root);
    g_setenv("XDG_RUNTIME_DIR",root,TRUE);
    g_setenv("WB_HELPER_ASK","0",TRUE);
    g_setenv("WB_RUNS_SCOPE","0",TRUE);
    g_setenv("WB_INPUT_IDLE_MS","120",TRUE);
    g_setenv("CLAUDE_CODE_MESSAGING_TOKEN","test",TRUE);
    g_setenv("CLAUDE_AGENT_SDK_UNTRUSTED","test",TRUE);
    g_setenv("WB_AUTHOR","test",TRUE);
    g_setenv("SHELL","/bin/false",TRUE);
    g_autofree char *path = g_strconcat(root,":/usr/bin:/bin",NULL);
    g_setenv("PATH",path,TRUE);
    g_autofree char *db = g_build_filename(root,"demo.db",NULL);
    helper_db = db;
    executable("mock-agent","#!/bin/bash\n"
        "test -z \"$WB_UNTRUSTED$WB_AUTHOR$BASH_ENV$CLAUDE_CODE_MESSAGING_TOKEN$CLAUDE_AGENT_SDK_UNTRUSTED\" || exit 3\n"
        "read -t 4 -r first || exit 4\n"
        "echo '{\"type\":\"system\",\"subtype\":\"init\",\"model\":\"mock\",\"session_id\":\"fake\"}'\n"
        "IFS= read -t 4 -r line || exit 5\n"
        "printf '%s' \"$line\" > received\n"
        "echo '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"one\",\"name\":\"Edit\"}]}}'\n"
        "echo '{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"one\",\"is_error\":true,\"content\":\"auto mode denied\"}]}}'\n"
        "echo '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"all done\",\"total_cost_usd\":0.03}'\n"
        "read -t 4 -r stray && exit 6\nexit 0\n");
    executable("mock-stop","#!/bin/bash\necho waiting\nsleep 8\n");
    executable("mock-tracker","#!/bin/bash\n[ \"$WB_TRACKER/$WB_PROJECT\" = usage/sample ] || exit 3\n"
              "echo 'Android 12/15'\necho 'Status: Ready'\n");
    executable("mock-version","#!/bin/bash\ncase $1 in --version) echo v1;; --help) echo --known;; *) exit 2;; esac\n");
    executable("gh","#!/bin/bash\nif [[ $1 = repo ]]; then echo example/public; else echo "
              "'{\"usageItems\":[{\"product\":\"Actions\",\"unitType\":\"Minutes\",\"sku\":\"Actions_Linux\",\"grossAmount\":0.6},"
              "{\"product\":\"Actions\",\"unitType\":\"Minutes\",\"sku\":\"Actions_Linux\",\"grossAmount\":3,\"repositoryName\":\"public\"}]}'; fi\n");
    executable("eas","#!/bin/bash\necho '{\"account\":{\"plan\":\"Free\"},\"builds\":{\"android\":{\"plan\":{\"used\":3,\"limit\":15}}}}'\n");
    offline = TRUE;
    agents_init();
    g_assert_false(g_file_test(policy_file,G_FILE_TEST_EXISTS));
    offline = FALSE;
    policy_init();
    commands();
    readings();
    resume_directory();
    agent_io();
    stop_and_adopt();
    stop_after_restart();
    bounded_wire();
    partial_logs();
    g_assert_true(g_file_set_contents(policy_file,"broken",6,NULL));
    policy_init();
    g_assert_null(policy_read());
    g_autoptr(Json) request = spec(55,"./mock-stop");
    refused("run",request);
    agents_stop();
    json_object_put(last);
    g_hash_table_unref(runs);
    g_hash_table_unref(asking);
    g_hash_table_unref(cancelled);
    g_clear_object(&prompt_cancel);
    g_free(run_dir);
    g_free(policy_file);
    g_assert_cmpint(chdir("/"),==,0);
    char *cleanup[] = {"/bin/rm","-r","--",root,NULL};
    int status;
    g_assert_true(g_spawn_sync(NULL,cleanup,NULL,0,NULL,NULL,NULL,NULL,&status,NULL));
    g_assert_true(g_spawn_check_wait_status(status,NULL));
    g_print("Native command approvals, tracker readings, typed messages, run events, stop, adoption and ACK passed.\n");
    return 0;
}
