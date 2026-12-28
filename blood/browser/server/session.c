// Private I/O for the Blood server. HTTP traffic never reaches the database
// channel. Only the bundled board logic gets its other end, as descriptor 3.
#include "http.h"
#include "storage.h"
#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <glib/gstdio.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAX_LINE (128u * 1024 * 1024)
#define MAX_QUEUED (192u * 1024 * 1024)
typedef struct {
    int read_fd, write_fd;
    guint read_source, write_source;
    GByteArray *input, *output;
    gsize searched, sent;
} Channel;
static Channel sql = {.read_fd=-1,.write_fd=-1}, board = {.read_fd=-1,.write_fd=-1};
static GPid worker;
static char *sync_file, *message;
static int port;
static gboolean demo, online, tick, stopping, failed;
static GByteArray *waiting;

static void failure(const char *reason) {
    if (!stopping && !failed) g_printerr("Local Workbench server: %s\n",reason);
    failed=TRUE;
}

int local_current(void) {
    // An unreadable, malformed or dangling pairing file still means the
    // desktop may have switched boards. Only ENOENT selects local storage.
    struct stat st;
    return sync_file && g_lstat(sync_file,&st)<0 && errno==ENOENT;
}

static gboolean writable(int fd,GIOCondition cond,gpointer data) {
    Channel *ch=data;
    while (ch->sent<ch->output->len) {
        ssize_t n=write(fd,ch->output->data+ch->sent,ch->output->len-ch->sent);
        if (n<0 && errno==EINTR) continue;
        if (n<0 && errno==EAGAIN) return G_SOURCE_CONTINUE;
        if (n<=0) { failure("worker pipe closed"); break; }
        ch->sent+=n;
    }
    ch->write_source=0;
    ch->sent=0;
    if (ch->output->len>1024*1024) {
        g_byte_array_unref(ch->output);
        ch->output=g_byte_array_new();
    } else g_byte_array_set_size(ch->output,0);
    return G_SOURCE_REMOVE;
}

static void send_bytes(Channel *ch,const void *bytes,gsize size,gboolean newline) {
    if (failed || stopping) return;
    if (size>MAX_QUEUED || ch->output->len-ch->sent+size+1>MAX_QUEUED)
        return failure("worker queue exceeded its size limit");
    if (ch->sent>1024*1024) {
        g_byte_array_remove_range(ch->output,0,ch->sent);
        ch->sent=0;
    }
    g_byte_array_append(ch->output,bytes,size);
    if (newline) g_byte_array_append(ch->output,(const guint8 *)"\n",1);
    if (!ch->write_source && writable(ch->write_fd,G_IO_OUT,ch))
        ch->write_source=g_unix_fd_add(ch->write_fd,G_IO_OUT|G_IO_ERR|G_IO_HUP,writable,ch);
}

void http_send(const char *json) {
    if (stopping || failed) return;
    gsize len=strlen(json);
    if (!online) {
        if (waiting->len+len+1>64*1024*1024) return failure("startup backlog exceeded its size limit");
        g_byte_array_append(waiting,(const guint8 *)json,len);
        g_byte_array_append(waiting,(const guint8 *)"\n",1);
    } else send_bytes(&board,json,len,TRUE);
}

static gboolean readable(int fd,GIOCondition cond,gpointer data) {
    Channel *ch=data;
    guint8 buf[65536];
    ssize_t n=read(fd,buf,sizeof buf);
    if (n<0 && (errno==EINTR || errno==EAGAIN)) return G_SOURCE_CONTINUE;
    if (n<=0 || ch->input->len+n>MAX_LINE) {
        failure(n<=0?"board logic exited":"oversized worker message");
        ch->read_source=0;
        return G_SOURCE_REMOVE;
    }
    g_byte_array_append(ch->input,buf,n);
    return G_SOURCE_CONTINUE;
}

static gboolean connect_channel(Channel *ch,int input,int output) {
    ch->read_fd=input; ch->write_fd=output;
    if (!g_unix_set_fd_nonblocking(input,TRUE,NULL) ||
        !g_unix_set_fd_nonblocking(output,TRUE,NULL)) return FALSE;
    ch->input=g_byte_array_new(); ch->output=g_byte_array_new();
    ch->read_source=g_unix_fd_add(input,G_IO_IN|G_IO_ERR|G_IO_HUP,readable,ch);
    return TRUE;
}

static char *take_line(Channel *ch) {
    if (ch->input->len==ch->searched) return NULL;
    guint8 *start=ch->input->data;
    guint8 *end=memchr(start+ch->searched,'\n',ch->input->len-ch->searched);
    if (!end) { ch->searched=ch->input->len; return NULL; }
    if (end==start || memchr(start,0,end-start)) { failure("invalid worker message"); return NULL; }
    char *line=g_strndup((char *)start,end-start);
    if (end-start>1024*1024) {
        GByteArray *rest=g_byte_array_new();
        g_byte_array_append(rest,end+1,ch->input->len-(end-start+1));
        g_byte_array_unref(ch->input);
        ch->input=rest;
    } else g_byte_array_remove_range(ch->input,0,end-start+1);
    ch->searched=0;
    return line;
}

static gboolean clock_tick(gpointer unused) { tick=TRUE; return G_SOURCE_CONTINUE; }
static gboolean stop(gpointer unused) { stopping=TRUE; return G_SOURCE_REMOVE; }
static gboolean eof(int fd,GIOCondition cond,gpointer unused) {
    char buf[128];
    ssize_t n=read(fd,buf,sizeof buf);
    if (n>0 || (n<0 && (errno==EINTR || errno==EAGAIN))) return G_SOURCE_CONTINUE;
    return stop(NULL);
}

static void prepare_worker(gpointer unused) {
    // This child may spawn long-lived agents, so target only the immediate
    // worker if the desktop is lost. No inherited process group signals.
    if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) _exit(1);
}

static gboolean start_logic(gboolean lan) {
    g_autofree char *exe=g_file_read_link("/proc/self/exe",NULL);
    if (!exe) return FALSE;
    g_autofree char *dir=g_path_get_dirname(exe);
    g_autofree char *js=g_build_filename(dir,"board-js",NULL);
    g_autofree char *bundle=g_build_filename(dir,"board.cjs",NULL);
    g_autofree char *scanner=g_build_filename(dir,"usage-scan",NULL);
    g_autofree char *pid=g_strdup_printf("%d",getpid());
    g_autofree char *bound=g_strdup_printf("%d",port);
    g_auto(GStrv) env=g_get_environ();
    env=g_environ_unsetenv(env,"NODE_OPTIONS");
    env=g_environ_unsetenv(env,"NODE_PATH");
    env=g_environ_unsetenv(env,"WB_BROWSER_SOCKET");
    env=g_environ_setenv(env,"WB_APP","1",TRUE);
    env=g_environ_setenv(env,"WB_SERVER_DEMO",demo?"1":"0",TRUE);
    env=g_environ_setenv(env,"WB_SERVER_LAN",lan?"1":"0",TRUE);
    env=g_environ_setenv(env,"WB_SERVER_PID",pid,TRUE);
    env=g_environ_setenv(env,"WB_PORT",bound,TRUE);
    env=g_environ_setenv(env,"WB_USAGE_HELPER",scanner,FALSE);
    // Keep the worker's footprint small without capping board data size.
    // These flags apply only to shared handlers, never to the renderer.
    const char *args[]={js,"--memory-reducer-favors-memory","--no-node-snapshot","--max-semi-space-size=1",
        "--optimize-for-size","--expose-gc",bundle,demo?"--demo":"--server",lan?"--lan":NULL,NULL};
    int fd[2], target=3, input, output;
    if (socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,fd)) return FALSE;
    g_autoptr(GError) err=NULL;
    gboolean ok=g_spawn_async_with_pipes_and_fds(NULL,args,(const gchar *const *)env,
        G_SPAWN_DO_NOT_REAP_CHILD|G_SPAWN_CLOEXEC_PIPES,prepare_worker,NULL,-1,-1,-1,
        &fd[1],&target,1,&worker,&input,&output,NULL,&err);
    close(fd[1]);
    if (!ok) { close(fd[0]); g_printerr("%s\n",err->message); return FALSE; }
    return connect_channel(&sql,fd[0],fd[0]) && connect_channel(&board,output,input);
}

int local_open(int mode) {
    demo=mode==1;
    gboolean lan=mode==3;
    const char *db=g_getenv("WB_DB"),*number=g_getenv("WB_PORT");
    guint64 requested;
    if (!db || !g_path_is_absolute(db) ||
        !g_ascii_string_to_unsigned(number?number:"4321",10,0,65535,&requested,NULL)) {
        failure("expected an absolute WB_DB and a valid port");
        return 0;
    }
    sync_file=g_strconcat(db,".sync.json",NULL);
    if (!local_current()) { failure("board pairing exists or is inaccessible"); return 0; }
    if (demo) {
        g_autofree char *expected=g_build_filename(g_get_home_dir(),"demo.db",NULL);
        if (requested || strcmp(db,expected)) return 0;
        int fd=open(db,O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
        if (fd<0) { failure("the demo needs a fresh database"); return 0; }
        close(fd);
    }
    signal(SIGPIPE,SIG_IGN);
    g_unix_signal_add(SIGTERM,stop,NULL);
    g_unix_signal_add(SIGINT,stop,NULL);
    g_unix_fd_add(STDIN_FILENO,G_IO_IN|G_IO_HUP|G_IO_ERR,eof,NULL);
    g_timeout_add(1000,clock_tick,NULL);
    waiting=g_byte_array_new();
    port=http_open(requested,lan);
    if (port<1 || !local_current() || !start_logic(lan)) return 0;
    return 1;
}

int64_t local_now(void) { return g_get_monotonic_time()/G_TIME_SPAN_SECOND; }
int local_next(void) {
    g_clear_pointer(&message,g_free);
    for (;;) {
        if (stopping) return 0;
        if (failed) return -1;
        if (tick) { tick=FALSE; return 4; }
        if ((message=take_line(&sql))) { storage_load(message); return 1; }
        if ((message=take_line(&board))) return !strcmp(message,"{\"t\":\"ready\"}")?3:2;
        if (!failed) g_main_context_iteration(NULL,TRUE);
    }
}
void local_query(void) {
    g_autofree char *reply=storage_finish();
    if (!reply) return failure("database channel failed");
    send_bytes(&sql,reply,strlen(reply),TRUE);
}
void local_respond(void) { http_reply(message); }
void local_maintain(const char *job) {
    g_autofree char *line=g_strdup_printf("{\"t\":\"maintenance\",\"job\":\"%s\"}",job);
    send_bytes(&board,line,strlen(line),TRUE);
}
void local_ready(void) {
    online=TRUE;
    if (waiting->len) send_bytes(&board,waiting->data,waiting->len,FALSE);
    g_clear_pointer(&waiting,g_byte_array_unref);
    if (demo) { printf("%d\n",port); fflush(stdout); }
}

static void disconnect_channel(Channel *ch) {
    if (ch->read_source) g_source_remove(ch->read_source);
    if (ch->write_source) g_source_remove(ch->write_source);
    if (ch->read_fd>=0) close(ch->read_fd);
    if (ch->write_fd>=0 && ch->write_fd!=ch->read_fd) close(ch->write_fd);
    g_clear_pointer(&ch->input,g_byte_array_unref);
    g_clear_pointer(&ch->output,g_byte_array_unref);
}
void local_close(void) {
    stopping=TRUE;
    http_close();
    if (worker>0) {
        kill(worker,SIGTERM);
        for (int i=0;i<50;i++) {
            if (waitpid(worker,NULL,WNOHANG)==worker) { worker=0; break; }
            g_usleep(10000);
        }
        if (worker) {
            kill(worker,SIGKILL);
            while (waitpid(worker,NULL,0)<0 && errno==EINTR) {}
        }
    }
    disconnect_channel(&board);
    disconnect_channel(&sql);
    storage_close();
    g_clear_pointer(&waiting,g_byte_array_unref);
    g_free(sync_file);
    g_free(message);
}
