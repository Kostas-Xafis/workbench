// Read-only repository operations. Pass arguments directly, and resolve
// board-supplied branch names against Git's own full ref names first.
#include "jobs.h"
#include <stdarg.h>
#include <stdio.h>
#include <glib/gstdio.h>

static char *execute(const char *dir, const char *tool, const char *objects, const char *alternate,
                     int *status, va_list args) {
    if (status) *status=-1;
    if (!dir || !g_path_is_absolute(dir)) return NULL;
    g_autoptr(GPtrArray) argv=g_ptr_array_new();
    g_ptr_array_add(argv,"timeout");
    g_ptr_array_add(argv,"-k2");
    g_ptr_array_add(argv,"15");
    g_ptr_array_add(argv,(char *)tool);
    char *arg;
    do { arg=va_arg(args,char *); g_ptr_array_add(argv,arg); } while(arg);
    g_auto(GStrv) env=g_get_environ();
    env=g_environ_setenv(env,"GIT_OPTIONAL_LOCKS","0",TRUE);
    env=g_environ_setenv(env,"GIT_TERMINAL_PROMPT","0",TRUE);
    env=g_environ_setenv(env,"GH_PROMPT_DISABLED","1",TRUE);
    env=g_environ_setenv(env,"GH_NO_UPDATE_NOTIFIER","1",TRUE);
    env=g_environ_setenv(env,"GH_NO_EXTENSION_UPDATE_NOTIFIER","1",TRUE);
    if (objects) {
        env=g_environ_setenv(env,"GIT_OBJECT_DIRECTORY",objects,TRUE);
        env=g_environ_setenv(env,"GIT_ALTERNATE_OBJECT_DIRECTORIES",alternate,TRUE);
    }
    g_autofree char *out=NULL;
    int wait;
    if (!g_spawn_sync(dir,(char **)argv->pdata,env,G_SPAWN_SEARCH_PATH|G_SPAWN_STDERR_TO_DEV_NULL,
                      NULL,NULL,&out,NULL,&wait,NULL) || !WIFEXITED(wait)) return NULL;
    if (status) *status=WEXITSTATUS(wait);
    if (WEXITSTATUS(wait)) return NULL;
    return g_utf8_make_valid(g_strchomp(out),-1);
}

char *command(const char *dir,const char *tool,...) {
    va_list args;
    va_start(args,tool);
    char *out=execute(dir,tool,NULL,NULL,NULL,args);
    va_end(args);
    return out;
}

#include "github.inc"

#define git(dir,...) command(dir,"git",__VA_ARGS__,NULL)
static char *default_branch(const char *dir) {
    g_autofree char *head=git(dir,"symbolic-ref","--short","refs/remotes/origin/HEAD");
    if (head && g_str_has_prefix(head,"origin/") && head[7]!='-') return g_strdup(head+7);
    g_autofree char *main=git(dir,"show-ref","--verify","--quiet","refs/heads/main");
    return g_strdup(main?"main":"master");
}

#define LINES(buf,line) g_auto(GStrv) line##_lines=g_strsplit((buf)?(buf):"","\n",-1); \
    for (char **line=line##_lines; *line; line++) if (**line)
#define LOCAL "refs/heads/"
#define REMOTE "refs/remotes/origin/"

static Json *branches(const char *dir,const char *base,const char *list,const char *prefix) {
    Json *out=ARR();
    LINES(list,line) {
        if (!g_str_has_prefix(*line,prefix) || !strcmp(*line,REMOTE "HEAD")) continue;
        char *date=strchr(*line,'\t');
        if (date) *date++=0;
        char *count=date?strchr(date,'\t'):NULL;
        if (count) *count++=0;
        const char *name=*line+strlen(prefix);
        if (!strcmp(*line,REMOTE "HEAD")) continue;
        if (!base) { PUSH(out,STR(name)); continue; }
        Json *b=OBJ();
        SET(b,"name",STR(name));
        if (date && !strcmp(prefix,LOCAL)) SET(b,"date",STR(date));
        if (length(out)<60 && count && g_ascii_isdigit(*count))
            SET(b,"ahead",INT(g_ascii_strtoll(count,NULL,10)));
        else if (length(out)<60) {
            g_autofree char *range=g_strconcat(base,"..",*line,NULL);
            g_autofree char *n=git(dir,"rev-list","--count",range);
            if (n) SET(b,"ahead",INT(g_ascii_strtoll(n,NULL,10)));
        }
        PUSH(out,b);
    }
    return out;
}

static Json *repo_state(const char *dir,const char *slug) {
    Json *o=OBJ(), *dirty=ARR(), *trees=ARR();
    SET(o,"project",STR(slug)); SET(o,"dirty",dirty); SET(o,"worktrees",trees);
    g_autofree char *base=default_branch(dir);
    g_autofree char *head=git(dir,"branch","--show-current");
    g_autofree char *status=git(dir,"status","--porcelain");
    // Modern Git counts every branch in one walk. Older Git needs the
    // bounded rev-list fallback above. A ')' would terminate the format atom.
    const char *fmt="--format=%(refname)%09%(committerdate:short)";
    g_autofree char *counts_fmt=g_strconcat(fmt,"%09%(ahead-behind:",base,")",NULL);
    g_autofree char *open=strchr(base,')')?NULL:git(dir,"branch","-a","--no-merged",base,counts_fmt);
    if (!open) open=git(dir,"branch","-a","--no-merged",base,fmt);
    g_autofree char *all=git(dir,"branch","-a","--format=%(refname)%09%(objectname)");
    g_autofree char *work=git(dir,"worktree","list","--porcelain");
    g_autofree char *last=git(dir,"log","-1","--format=%h %cr · %s");
    gboolean ok=head && status && open && all && work && last;
    SET(o,"ok",BOOL(ok)); SET(o,"branch",STR(ok?head:"")); SET(o,"lastCommit",STR(ok?last:""));
    SET(o,"unmerged",branches(dir,base,ok?open:NULL,LOCAL));
    int ahead=0,behind=0;
    if (ok) {
        g_autofree char *counts=git(dir,"rev-list","--left-right","--count","@{upstream}...HEAD");
        if (counts) sscanf(counts,"%d%d",&behind,&ahead);
        SET(o,"base",STR(base)); SET(o,"branches",branches(dir,NULL,all,LOCAL));
        SET(o,"remoteBranches",branches(dir,NULL,all,REMOTE));
        Json *tips=OBJ();
        LINES(all,r) {
            char *hash=strchr(*r,'\t');
            if(!hash) continue;
            *hash++=0;
            if(g_str_has_prefix(*r,LOCAL)) SET(tips,*r+strlen(LOCAL),STR(hash));
            else if(g_str_has_prefix(*r,REMOTE) && strcmp(*r,REMOTE "HEAD") && !GET(tips,*r+strlen(REMOTE)))
                SET(tips,*r+strlen(REMOTE),STR(hash));
        }
        SET(o,"tips",tips);
        SET(o,"remoteUnmerged",branches(dir,base,open,REMOTE));
        if (*head && strcmp(head,base)) {
            g_autofree char *other=git(dir,"branch","--no-merged","HEAD","--format=%(refname)");
            SET(o,"unmergedHead",branches(dir,NULL,other,LOCAL));
        }
        LINES(status,d) PUSH(dirty,STR(*d));
        g_auto(GStrv) blocks=g_strsplit(work,"\n\n",-1);
        for (int i=1;blocks[i];i++) {
            Json *tree=OBJ();
            SET(tree,"branch",STR("(detached)"));
            LINES(blocks[i],w) {
                if (g_str_has_prefix(*w,"worktree ")) {
                    g_autofree char *path=board_path(*w+9);
                    SET(tree,"path",STR(path));
                } else if (g_str_has_prefix(*w,"branch " LOCAL)) SET(tree,"branch",STR(*w+strlen("branch " LOCAL)));
            }
            PUSH(trees,tree);
        }
    } else SET(o,"error",STR(*dir?"cannot read Git repository":"no path"));
    SET(o,"ahead",INT(ahead)); SET(o,"behind",INT(behind));
    return o;
}

static Json *ref_map(const char *dir) {
    g_autofree char *output=git(dir,"for-each-ref","--format=%(refname)",REMOTE,LOCAL);
    if (!output) return NULL;
    Json *refs=OBJ();
    LINES(output,r) {
        if (g_str_has_prefix(*r,LOCAL)) SET(refs,*r+strlen(LOCAL),STR(*r));
        else if (g_str_has_prefix(*r,REMOTE) && strcmp(*r,REMOTE "HEAD") && !GET(refs,*r+strlen(REMOTE)))
            SET(refs,*r+strlen(REMOTE),STR(*r));
    }
    return refs;
}
static const char *full_ref(Json *refs,const char *branch) {
    return *branch=='-' || strlen(branch)>=250 ? "" : str(refs,branch);
}
static Json *commit_info(const char *line,const char *target) {
    g_auto(GStrv) parts=g_strsplit(line,"\x1f",3);
    Json *o=OBJ();
    SET(o,"short",STR(parts[0])); SET(o,"subject",STR(parts[1]?:""));
    if (target) {
        SET(o,"into",STR(target)); SET(o,"by",STR(parts[1] && parts[2]?"ref":"branch"));
        if (parts[1] && parts[2]) {
            g_autoptr(GDateTime) at=g_date_time_new_from_unix_utc(g_ascii_strtoll(parts[2],NULL,10));
            if (at) {
                g_autofree char *stamp=g_date_time_format(at,"%F %T");
                SET(o,"at",STR(stamp));
            }
        }
    }
    return o;
}
static Json *diff_stat(const char *dir,const char *branch,GError **err) {
    g_autoptr(Json) refs=ref_map(dir);
    const char *ref=full_ref(refs,branch);
    if (!*ref) return error_msg(err,"branch isn't on this computer");
    g_autofree char *base=default_branch(dir);
    g_autofree char *range=g_strconcat(base,"..",ref,NULL),*span=g_strconcat(base,"...",ref,NULL);
    g_autofree char *log=git(dir,"log","-n","100","--format=%h%x1f%s",range);
    g_autofree char *num=git(dir,"diff","--numstat",span);
    if (!log || !num) return error_msg(err,"could not read branch changes");
    Json *o=OBJ(), *commits=ARR(), *files=ARR();
    SET(o,"branch",STR(branch)); SET(o,"base",STR(base)); SET(o,"commits",commits); SET(o,"files",files);
    LINES(log,c) PUSH(commits,commit_info(*c,NULL));
    gint64 added=0,removed=0;
    LINES(num,f) {
        if (length(files)>=500) break;
        g_auto(GStrv) parts=g_strsplit(*f,"\t",3);
        if (!parts[1] || !parts[2]) continue;
        Json *file=OBJ();
        SET(file,"path",STR(parts[2]));
        SET(file,"added",*parts[0]=='-'?NULL:INT(g_ascii_strtoll(parts[0],NULL,10)));
        SET(file,"removed",*parts[1]=='-'?NULL:INT(g_ascii_strtoll(parts[1],NULL,10)));
        added+=NUM(GET(file,"added")); removed+=NUM(GET(file,"removed"));
        PUSH(files,file);
    }
    SET(o,"added",INT(added)); SET(o,"removed",INT(removed));
    return o;
}

// merge-tree's trial objects must never land in the user's object database.
static int trial(const char *dir,const char *scratch,const char *alternate,...) {
    va_list args;
    va_start(args,alternate);
    int status;
    g_free(execute(dir,"git",scratch,alternate,&status,args));
    va_end(args);
    return status;
}
static Json *merge_clean(const char *dir,const char *base,const char *ref) {
    g_autofree char *objects=git(dir,"rev-parse","--path-format=absolute","--git-path","objects");
    if (!objects || strchr(objects,':')) return NULL;
    g_autofree char *scratch=g_dir_make_tmp("workbench-merge-XXXXXX",NULL);
    if (!scratch) return NULL;
    int status=trial(dir,scratch,objects,"merge-tree","--write-tree","--name-only","--no-messages",base,ref,NULL);
    g_free(command(dir,"/usr/bin/rm","-r","--",scratch,NULL));
    return status==0 || status==1 ? BOOL(!status):NULL;
}
static Json *branch_stats(const char *dir,const char *base,const char *ref) {
    g_autofree char *range=g_strconcat(base,"..",ref,NULL),*span=g_strconcat(base,"...",ref,NULL);
    g_autofree char *ahead=git(dir,"rev-list","--count",range);
    g_autofree char *stat=git(dir,"diff","--numstat",span);
    g_autofree char *last=git(dir,"log","-1","--format=%s",ref);
    if (!ahead || !stat || !last) return NULL;
    gint64 files=0,added=0,removed=0;
    LINES(stat,f) {
        char *col=strchr(*f,'\t');
        if (!col) continue;
        files++;
        added+=g_ascii_strtoll(*f,NULL,10);
        removed+=g_ascii_strtoll(col+1,NULL,10);
    }
    Json *o=OBJ();
    SET(o,"ahead",INT(g_ascii_strtoll(ahead,NULL,10))); SET(o,"files",INT(files));
    SET(o,"added",INT(added)); SET(o,"removed",INT(removed));
    SET(o,"last",STR(last)); SET(o,"clean",merge_clean(dir,base,ref));
    return o;
}

static gboolean named_commits(const char *dir,const char *target,Json *want,Json *found) {
    g_autoptr(GRegex) pattern=g_regex_new("\\bwb-([2-9a-hjkmnp-z]{4})\\b",G_REGEX_CASELESS,0,NULL);
    for (size_t i=0;i<length(want);i+=200) {
        g_autoptr(GString) grep=g_string_new("--grep=wb-(");
        g_autoptr(Json) chunk=OBJ();
        for (size_t j=i;j<MIN(i+200,length(want));j++) {
            g_autofree char *id=g_ascii_strdown(str(AT(want,j),"ref"),-1);
            if (strlen(id)!=4 || strspn(id,"23456789abcdefghjkmnpqrstuvwxyz")!=4 || GET(chunk,id)) continue;
            if (json_object_object_length(chunk)) g_string_append_c(grep,'|');
            g_string_append(grep,id);
            SET(chunk,id,BOOL(TRUE));
        }
        if (!json_object_object_length(chunk)) continue;
        g_string_append(grep,")([^0-9a-z]|$)");
        g_autofree char *log=git(dir,"log",target,"-i","-E",grep->str,"--format=%h%x1f%s%x1f%ct");
        if (!log) return FALSE;
        LINES(log,l) {
            g_autoptr(GMatchInfo) m=NULL;
            g_regex_match(pattern,*l,0,&m);
            while (g_match_info_matches(m)) {
                g_autofree char *hit=g_match_info_fetch(m,1);
                g_autofree char *id=g_ascii_strdown(hit,-1);
                if (GET(chunk,id) && !GET(found,id)) SET(found,id,commit_info(*l,target));
                g_match_info_next(m,NULL);
            }
        }
    }
    return TRUE;
}

static Json *landing(const char *dir,Json *p) {
    Json *o=OBJ(), *want=GET(p,"want");
    g_autoptr(Json) items=ARR(),found=OBJ(),named=OBJ(),stats=OBJ(),checked=OBJ(),merged=OBJ();
    g_autoptr(Json) refs=ref_map(dir);
    g_autofree char *base=default_branch(dir);
    g_autofree char *base_tip=git(dir,"rev-parse","--verify",base);
    SET(o,"project",STR(str(p,"slug")));
    if (!refs || !base_tip || !named_commits(dir,base,want,found)) goto failed;
    SET(o,"baseTip",STR(base_tip));
    EACH(want,i) {
        Json *w=AT(want,i);
        g_autofree char *id=g_ascii_strdown(str(w,"ref"),-1);
        const char *branch=str(w,"branch");
        if (!GET(named,branch) && GET(found,id)) SET(named,branch,REF(GET(found,id)));
    }
    EACH(want,i) {
        Json *w=AT(want,i), *f=OBJ();
        g_autofree char *id=g_ascii_strdown(str(w,"ref"),-1);
        const char *branch=str(w,"branch"),*ref=full_ref(refs,branch);
        SET(f,"ref",STR(id)); SET(f,"branch",STR(branch));
        SET(f,"where",STR(!*ref?"gone":g_str_has_prefix(ref,LOCAL)?"local":"remote"));
        PUSH(items,f);
        Json *hit=GET(found,id);
        SET(f,"landed",NULL);
        g_autofree char *revision=g_ascii_strdown(str(w,"revision"),-1);
        gboolean valid=g_regex_match_simple("^[0-9a-f]{7,64}\\z",revision,0,0);
        if (!*ref) {
            if (!valid) continue;
            g_autofree char *ancestor=git(dir,"merge-base","--is-ancestor",revision,base_tip);
            if (!ancestor) continue;
            g_autofree char *log=git(dir,"log","-1","--format=%h%x1f%s%x1f%ct",revision);
            if (!log || !*log) continue;
            SET(f,"landed",commit_info(log,base));
            SET(f,"verifiedRevision",STR(revision));
            continue;
        }
        if (!GET(checked,ref)) {
            g_autofree char *sha=git(dir,"rev-parse","--verify",ref);
            if (!sha) goto failed;
            SET(checked,ref,STR(sha));
            g_autofree char *ok=git(dir,"merge-base","--is-ancestor",sha,base_tip);
            if (ok) {
                g_autofree char *tip=git(dir,"log","-1","--format=%h%x1f%s",sha);
                if (!tip || !*tip) goto failed;
                SET(merged,ref,commit_info(tip,base));
            }
        }
        SET(f,"tip",REF(GET(checked,ref)));
        g_autofree char *ancestor=valid?git(dir,"merge-base","--is-ancestor",revision,str(checked,ref)):NULL;
        gboolean contains=!*revision || ancestor;
        if (ancestor) SET(f,"verifiedRevision",STR(revision));
        if (contains && GET(merged,ref)) {
            Json *landed=hit?json_tokener_parse(json(hit)):REF(GET(merged,ref));
            SET(landed,"by",STR("branch")); SET(f,"landed",landed);
            continue;
        }
        Json *there=hit?:GET(named,branch);
        if (contains && there) {
            g_autofree char *cherry=git(dir,"cherry",base_tip,str(checked,ref));
            if (!cherry) goto failed;
            if (*cherry!='+' && !strstr(cherry,"\n+")) { SET(f,"landed",REF(there)); continue; }
        }
        if (!GET(stats,ref)) {
            if (json_object_object_length(stats)>=60) continue;
            Json *s=branch_stats(dir,base,ref);
            if (!s) goto failed;
            SET(stats,ref,s);
        }
        json_object_object_foreach(GET(stats,ref),key,val) { SET(f,key,REF(val)); }
    }
    SET(o,"items",REF(items)); SET(o,"ok",BOOL(TRUE)); SET(o,"base",STR(base));
    return o;
failed:
    SET(o,"items",ARR()); SET(o,"ok",BOOL(FALSE)); SET(o,"base",STR(""));
    SET(o,"error",STR(*dir?"cannot read branch history":"no path"));
    return o;
}

Json *repository_job(const char *kind,Json *data,GError **err) {
    if (!strcmp(kind,"diffstat")) {
        g_autofree char *dir=local_path(str(GET(data,"project"),"path"));
        return diff_stat(dir,str(data,"branch"),err);
    }
    gboolean code=!strcmp(kind,"code");
    Json *out=code?OBJ():ARR(), *projects=GET(data,"projects");
    EACH(projects,i) {
        Json *p=AT(projects,i);
        const char *slug=str(p,"slug");
        g_autofree char *dir=local_path(str(p,"path"));
        if (code) {
            g_autoptr(Json) links=code_links(dir);
            if (links) { json_object_object_foreach(links,k,v) { SET(out,k,REF(v)); } }
        } else if (!strcmp(kind,"git")) PUSH(out,repo_state(dir,slug));
        else if (!strcmp(kind,"ghruns")) PUSH(out,gh_runs(dir,slug));
        else PUSH(out,landing(dir,p));
    }
    return out;
}
