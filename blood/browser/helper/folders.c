// Publish only project locations and normalized remotes. Keep the mapping
// used by running jobs stable during refresh, including nested worktrees.
#include "jobs.h"
#include <stdio.h>
#include <sys/stat.h>
#include <stdlib.h>

static GMutex lock;
static Json *mapping;
static char *translate(const char *path,const char *key,const char *other) {
    if (!path) return g_strdup("");
    size_t best=0;
    const char *chosen=NULL;
    g_mutex_lock(&lock);
    EACH(mapping,i) {
        Json *entry=AT(mapping,i);
        const char *base=str(entry,key);
        if (json_object_get_boolean(GET(entry,"exists")) && *str(entry,other) &&
            strlen(base)>best && within(path,base)) {
            best=strlen(base);
            chosen=str(entry,other);
        }
    }
    char *result=chosen ? g_strconcat(chosen,path+best,NULL) : g_strdup(path);
    g_mutex_unlock(&lock);
    return result;
}
char *local_path(const char *path) { return translate(path,"path","folder"); }
char *board_path(const char *path) { return translate(path,"folder","path"); }

static char *normalize(const char *url) {
    g_autofree char *lower=g_ascii_strdown(url,-1);
    char *s=g_strstrip(lower);
    size_t n=strlen(s);
    while (n && s[n-1]=='/') s[--n]=0;
    if (g_str_has_suffix(s,".git")) s[n-4]=0;
    if (strstr(s,"://")) {
        g_autoptr(GUri) uri=g_uri_parse(s,G_URI_FLAGS_NONE,NULL);
        return (uri && g_uri_get_host(uri)) ? g_strconcat(g_uri_get_host(uri),g_uri_get_path(uri),NULL) : g_strdup("");
    }
    char *user=strrchr(s,'@');
    if (user) s=user+1;
    char *colon=strchr(s,':');
    if (colon && colon[1]!='/') *colon='/';
    return g_strdup(s);
}
char *remote_of(const char *dir) {
    g_autofree char *dot=g_build_filename(dir,".git",NULL);
    if (!g_file_test(dot,G_FILE_TEST_EXISTS)) return g_strdup("");
    g_autofree char *url=command(dir,"git","config","--get","remote.origin.url",NULL);
    return normalize(url ? url : "");
}

static char *near_home(const char *path) {
    g_autoptr(GRegex) pattern=g_regex_new("^(~|/home/[^/]+|/Users/[^/]+|/root|[A-Za-z]:/Users/[^/]+)/(.+)$",0,0,NULL);
    g_autofree char *normalized=g_strdup(path);
    g_strdelimit(normalized,"\\",'/');
    g_autoptr(GMatchInfo) m=NULL;
    if (!g_regex_match(pattern,normalized,0,&m)) return NULL;
    g_autofree char *rest=g_match_info_fetch(m,2);
    g_auto(GStrv) parts=g_strsplit(rest,"/",-1);
    g_autofree char *dir=g_strdup(g_get_home_dir());
    for (int i=0;parts[i];i++) {
        if (!*parts[i] || !strcmp(parts[i],".")) continue;
        if (!strcmp(parts[i],"..")) return NULL;
        char *next=g_build_filename(dir,parts[i],NULL);
        if (!g_file_test(next,G_FILE_TEST_IS_DIR)) {
            g_clear_pointer(&next,g_free);
            g_autoptr(GDir) files=g_dir_open(dir,0,NULL);
            if (!files) return NULL;
            const char *s;
            while ((s=g_dir_read_name(files))) {
                if (g_ascii_strcasecmp(parts[i],s)) continue;
                g_autofree char *candidate=g_build_filename(dir,s,NULL);
                if (!g_file_test(candidate,G_FILE_TEST_IS_DIR)) continue;
                if (next) { g_free(next); return NULL; }
                next=g_steal_pointer(&candidate);
            }
            if (!next) return NULL;
        }
        g_free(dir);
        dir=next;
    }
    return g_steal_pointer(&dir);
}
static void repos(GPtrArray *dirs,const char *dir,int depth,int *remaining) {
    g_autoptr(GDir) files=g_dir_open(dir,0,NULL);
    if (!files) return;
    const char *name;
    while (*remaining>0 && (name=g_dir_read_name(files))) {
        if (*name=='.' || !strcmp(name,"node_modules") || !g_utf8_validate(name,-1,NULL)) continue;
        g_autofree char *p=g_build_filename(dir,name,NULL);
        if (g_file_test(p,G_FILE_TEST_IS_SYMLINK) || !g_file_test(p,G_FILE_TEST_IS_DIR)) continue;
        --*remaining;
        g_autofree char *dot=g_build_filename(p,".git",NULL);
        if (g_file_test(dot,G_FILE_TEST_EXISTS)) g_ptr_array_add(dirs,g_strdup(p));
        else if (depth>1) repos(dirs,p,depth-1,remaining);
    }
}
static gboolean taken(Json *list,const char *path) {
    EACH(list,i) if (!strcmp(str(AT(list,i),"folder"),path)) return TRUE;
    return FALSE;
}
static char *by_remote(Json *list,Json *p,Json *index) {
    g_autofree char *remote=normalize(str(p,"remote"));
    if (!*remote) return NULL;
    g_autofree char *name=g_path_get_basename(str(p,"path"));
    // Share one discovery pass across all projects with moved folders.
    if (!json_object_object_length(index)) {
        g_autofree char *root=g_build_filename(g_get_home_dir(),"Projects",NULL);
        g_autoptr(GPtrArray) dirs=g_ptr_array_new_with_free_func(g_free);
        int left=3000;
        repos(dirs,root,3,&left);
        SET(index,"",ARR());
        for (guint i=0;i<dirs->len;i++) {
            const char *dir=g_ptr_array_index(dirs,i);
            if (taken(list,dir)) continue;
            g_autofree char *r=remote_of(dir);
            if (!*r) continue;
            if (!GET(index,r)) SET(index,r,ARR());
            PUSH(GET(index,r),STR(dir));
        }
    }
    Json *matches=GET(index,remote);
    const char *best=NULL;
    int score=G_MAXINT;
    EACH(matches,i) {
        const char *dir=text(AT(matches,i));
        if (taken(list,dir)) continue;
        g_autofree char *base=g_path_get_basename(dir);
        int rank=(g_ascii_strcasecmp(name,base) ? 100000:0)+strlen(dir);
        if (rank<score) { best=dir; score=rank; }
    }
    return g_strdup(best);
}
static int compare(const void *a,const void *b) {
    return g_strcmp0(*(const char *const *)a,*(const char *const *)b);
}
Json *discover(Json *projects) {
    Json *places=ARR(),*out=OBJ(),*found=ARR(),*folders=ARR(),*remotes=OBJ();
    g_autoptr(GPtrArray) names=g_ptr_array_new();
    g_autoptr(Json) index=OBJ();
    for (int pass=0;pass<2;pass++) EACH(projects,i) {
        Json *p=AT(projects,i);
        const char *path=str(p,"path"),*slug=str(p,"slug"),*here=str(p,"here");
        if (!*slug || (!*path && !*here)) continue;
        const char *how="set";
        g_autofree char *folder=NULL;
        if (*here) folder=g_strdup(here);
        else if (g_path_is_absolute(path) && g_file_test(path,G_FILE_TEST_IS_DIR)) {
            folder=g_strdup(path); how="same";
        }
        if (!!pass == !!folder) continue;
        if (!folder) { folder=near_home(path); how="home"; }
        if (!folder) { folder=by_remote(places,p,index); how="remote"; }
        if (!folder) continue;
        gboolean exists=g_file_test(folder,G_FILE_TEST_IS_DIR);
        Json *row=OBJ();
        SET(row,"slug",STR(slug)); SET(row,"folder",STR(folder)); SET(row,"how",STR(how));
        if (exists) {
            PUSH(found,json_tokener_parse(json(row)));
            g_autofree char *remote=remote_of(folder);
            if (*remote) SET(remotes,slug,STR(remote));
            if (*path) g_ptr_array_add(names,(char *)path);
        }
        SET(row,"exists",BOOL(exists)); SET(row,"path",STR(path)); PUSH(places,row);
    }
    g_ptr_array_sort(names,compare);
    for (guint i=0;i<names->len;i++) {
        char *name=g_ptr_array_index(names,i);
        if (!i || strcmp(name,g_ptr_array_index(names,i-1))) PUSH(folders,STR(name));
    }
    SET(out,"folders",folders); SET(out,"found",found); SET(out,"remotes",remotes);
    g_autofree char *path=g_strconcat(helper_db,".folders.json",NULL);
    g_autoptr(Json) cache=OBJ();
    SET(cache,"at",INT(g_get_real_time()/1000)); SET(cache,"places",REF(places));
    g_file_set_contents_full(path,json(cache),-1,G_FILE_SET_CONTENTS_CONSISTENT,0600,NULL);
    g_mutex_lock(&lock);
    json_object_put(mapping);
    mapping=places;
    g_mutex_unlock(&lock);
    return out;
}

static char *read_small(const char *path,gsize *size) {
    struct stat s;
    char *contents=NULL;
    if (path && !lstat(path,&s) && S_ISREG(s.st_mode) && s.st_size<=1024*1024)
        g_file_get_contents(path,&contents,size,NULL);
    return contents;
}
static Json *project_status(const char *path) {
    g_autofree char *dir=local_path(path);
    g_autofree char *dot=g_build_filename(dir,".git",NULL);
    Json *out=OBJ(),*folder=OBJ(),*agents=OBJ(),*files=ARR();
    SET(out,"folder",folder); SET(out,"agents",agents);
    SET(folder,"exists",BOOL(*dir && g_file_test(dir,G_FILE_TEST_IS_DIR)));
    SET(folder,"git",BOOL(*dir && g_file_test(dot,G_FILE_TEST_EXISTS)));
    const char *names[]={"AGENTS.md","CLAUDE.md",NULL},*file=names[0],*state="none";
    int version=-1;
    for (int i=0;*dir && names[i];i++) {
        g_autofree char *full=g_build_filename(dir,names[i],NULL);
        g_autofree char *contents=read_small(full,NULL);
        if (!contents) continue;
        PUSH(files,STR(names[i]));
        char *hit=strstr(contents,"<!-- workbench rules v");
        int v;
        if (hit && sscanf(hit,"<!-- workbench rules v%d",&v)==1) {
            if (version<0 || v<version) { version=v; file=names[i]; state=v>=6?"current":"outdated"; }
        } else if (!strcmp(state,"none") && g_regex_match_simple("\\bwb (show|start|done|add|ls)\\b|\\bworkbench\\b",contents,G_REGEX_CASELESS,0)) {
            state="manual"; file=names[i];
        }
    }
    SET(agents,"state",STR(state)); SET(agents,"file",STR(file));
    SET(agents,"version",version<0?NULL:INT(version)); SET(agents,"files",files);
    g_autofree char *prompt=g_strdup_printf("Set up %s to work with my Workbench: run `wb integrate %s` and follow what it says. Ask me before you add the project to the board, change my Claude Code settings or move any to-do lists.",path,path);
    SET(agents,"prompt",STR(prompt));
    return out;
}
static int by_name(const void *a,const void *b) {
    return g_ascii_strcasecmp(str(*(Json *const*)a,"name"),str(*(Json *const*)b,"name"));
}
static Json *candidates(Json *list) {
    Json *result=ARR();
    g_autoptr(GHashTable) taken=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    g_autoptr(GPtrArray) roots=g_ptr_array_new_with_free_func(g_free);
    g_ptr_array_add(roots,g_build_filename(g_get_home_dir(),"Projects",NULL));
    EACH(list,i) {
        const char *p=str(AT(list,i),"path");
        if (!*p) continue;
        char *dir=local_path(p);
        g_ptr_array_add(roots,g_path_get_dirname(dir));
        g_hash_table_add(taken,g_strdup(p));
        g_hash_table_add(taken,dir);
    }
    for (guint i=0;i<roots->len;i++) {
        const char *root=g_ptr_array_index(roots,i);
        g_autoptr(GDir) d=g_dir_open(root,0,NULL);
        if (!d) continue;
        const char *name;
        while ((name=g_dir_read_name(d))) {
            if (*name=='.' || !g_utf8_validate(name,-1,NULL)) continue;
            g_autofree char *full=g_build_filename(root,name,NULL);
            g_autofree char *dot=g_build_filename(full,".git",NULL);
            if (!g_file_test(dot,G_FILE_TEST_EXISTS) || !g_hash_table_add(taken,g_strdup(full))) continue;
            GString *slug=g_string_new(NULL);
            for (const char *p=name;*p && slug->len<40;p++) {
                if (!g_ascii_isalnum(*p)) {
                    if (slug->len && !g_str_has_suffix(slug->str,"-")) g_string_append_c(slug,'-');
                    continue;
                }
                if (p>name && g_ascii_isupper(*p) && (g_ascii_islower(p[-1]) || g_ascii_isdigit(p[-1])))
                    g_string_append_c(slug,'-');
                g_string_append_c(slug,g_ascii_tolower(*p));
            }
            if (g_str_has_suffix(slug->str,"-")) g_string_truncate(slug,slug->len-1);
            Json *row=OBJ();
            SET(row,"path",STR(full)); SET(row,"name",STR(name));
            SET(row,"slug",STR(slug->len ? slug->str : "project"));
            g_string_free(slug,TRUE); PUSH(result,row);
        }
    }
    json_object_array_sort(result,by_name);
    if (length(result)>60) json_object_array_del_idx(result,60,length(result)-60);
    return result;
}
static Json *logo(Json *project) {
    const char *icon=str(project,"icon");
    g_autofree char *dir=local_path(str(project,"path"));
    if (!*dir) return NULL;
    g_autofree char *path=NULL;
    if (*icon) path=g_path_is_absolute(icon)?local_path(icon):g_build_filename(dir,icon,NULL);
    else {
        g_autofree char *files=command(dir,"git","ls-files",NULL);
        if (!files) return NULL;
        g_auto(GStrv) lines=g_strsplit(files,"\n",-1);
        int best=G_MININT;
        for (int i=0;lines[i];i++) {
            g_autofree char *lower=g_ascii_strdown(lines[i],-1);
            g_autofree char *name=g_path_get_basename(lower);
            if (!g_regex_match_simple("^(app-icon|icon|logo|favicon).*\\.(svg|png|ico|jpe?g|webp)$",name,0,0)) continue;
            int rank=g_str_has_prefix(name,"favicon")?6:g_str_has_prefix(name,"logo")?8:10;
            rank+=g_str_has_suffix(name,".svg")?6:g_str_has_suffix(name,".png")?4:g_str_has_suffix(name,".ico")?0:2;
            if (g_regex_match_simple("^(app-icon|icon|logo|favicon)\\.",name,0,0)) rank+=2;
            if (g_regex_match_simple("(^|/)(archive|legacy|node_modules|tests?|fixtures?|examples?|vendor|dist|build)/",lower,0,0)) rank-=20;
            for (const char *p=lower;*p;p++) if (*p=='/') rank--;
            if (rank>best) { best=rank; g_free(path); path=g_build_filename(dir,lines[i],NULL); }
        }
    }
    g_autofree char *root=realpath(dir,NULL),*full=path?realpath(path,NULL):NULL;
    if (!root || !full || !within(full,root)) return NULL;
    const char *ext=strrchr(full,'.');
    if (!ext) return NULL;
    const char *types[][2]={{".png","image/png"},{".svg","image/svg+xml"},{".jpg","image/jpeg"},{".jpeg","image/jpeg"},{".ico","image/x-icon"},{".webp","image/webp"}};
    for (guint i=0;i<G_N_ELEMENTS(types);i++) if (!g_ascii_strcasecmp(ext,types[i][0])) {
        size_t n;
        g_autofree char *bytes=read_small(full,&n);
        if (!bytes) return NULL;
        g_autofree char *encoded=g_base64_encode((guchar*)bytes,n);
        Json *out=OBJ(); SET(out,"type",STR(types[i][1])); SET(out,"b64",STR(encoded));
        return out;
    }
    return NULL;
}
Json *folder_job(const char *kind,Json *payload,GError **err) {
    if (!strcmp(kind,"logo")) return logo(GET(payload,"project"));
    if (!strcmp(kind,"folders")) return candidates(GET(payload,"projects"));
    Json *out=OBJ(),*paths=GET(payload,"paths");
    EACH(paths,i) {
        const char *p=text(AT(paths,i));
        SET(out,p,project_status(p));
    }
    return out;
}
