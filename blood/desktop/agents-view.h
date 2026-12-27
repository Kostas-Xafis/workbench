// The Agents page holds one server snapshot. Limit widgets, not results, and
// avoid rebuilding the page on an unchanged poll (preserves keyboard focus).
#pragma once
#include "preview.h"
#define AV_GET(o,k) json_object_object_get((o),(k))
enum { AV_RUNNING, AV_READY, AV_STUCK, AV_LOST, AV_FINISHED, AV_WAITS, AV_N };
static const char *av_keys[] = {"running","ready","stuck","lost","finished","waits_on_you"};
static struct {
    GtkWidget *root, *body, *summary, *project, *lanes, *info, *refresh;
    json_object *data, *projects;
    guint show[AV_N], timer, serial;
    gint64 since;
    gboolean active, loading, confirming, busy, filtering, offline, member;
    GSList *timers;
    GQueue writes;
    GHashTable *ready;
} av;
// Reuse the sidebar count response for Catch up's merge link. Keep IDs only.
static void av_record_ready(json_object *data) {
    if (!av.ready) av.ready=g_hash_table_new(g_direct_hash,g_direct_equal);
    g_hash_table_remove_all(av.ready);
    json_object *rows=AV_GET(data,"ready");
    for (size_t n=0;n<ed_count(rows);n++) {
        json_object *row=ed_at(rows,n), *also=AV_GET(row,"also");
        g_hash_table_add(av.ready,GINT_TO_POINTER(intfield(AV_GET(row,"item"),"id")));
        for (size_t k=0;k<ed_count(also);k++)
            g_hash_table_add(av.ready,GINT_TO_POINTER(intfield(ed_at(also,k),"id")));
    }
}
static void av_draw(void);
static void av_load(void);
static void av_clear(GtkWidget *box) {
    g_autoptr(GList) children = gtk_container_get_children(GTK_CONTAINER(box));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
}
static GtkWidget *av_text(GtkWidget *box, const char *name, const char *text, int lines, gboolean expand) {
    GtkWidget *l = pack(box,gtk_label_new(text),expand);
    gtk_widget_set_name(l,name);
    gtk_label_set_xalign(GTK_LABEL(l),0);
    gtk_label_set_ellipsize(GTK_LABEL(l),PANGO_ELLIPSIZE_END);
    gtk_label_set_line_wrap(GTK_LABEL(l),lines > 1);
    gtk_label_set_line_wrap_mode(GTK_LABEL(l),PANGO_WRAP_WORD_CHAR);
    gtk_label_set_lines(GTK_LABEL(l),lines);
    gtk_widget_set_tooltip_text(l,text);
    return l;
}
static void av_info(const char *text) {
    gtk_label_set_text(GTK_LABEL(av.info),text);
    gtk_widget_set_tooltip_text(av.info,text);
    gtk_widget_set_visible(av.info,*text != 0);
}
static const char *av_name(json_object *item) {
    json_object *projects = AV_GET(board_data,"projects");
    const char *slug = strfield(item,"project");
    for (size_t i = 0; i < ed_count(projects); i++)
        if (ed_is(ed_at(projects,i),"slug",slug)) return strfield(ed_at(projects,i),"name");
    return slug;
}
static gboolean av_matches(json_object *row) {
    const char *slug = gtk_combo_box_get_active_id(GTK_COMBO_BOX(av.project));
    const char *project = strfield(AV_GET(row,"item"),"project");
    return slug && *slug ? !strcmp(project,slug) : nav_in_group(project);
}
static gboolean av_clean(json_object *row) {
    return av_matches(row) && intfield(AV_GET(row,"diff"),"clean") && intfield(AV_GET(row,"land"),"allowed");
}
// A note must succeed before the item is moved. Stop a batch on the first
// refusal, including a change in permissions or a daily limit.
static void av_queue(const char *method, const char *path, json_object *body) {
    json_object *msg = json_object_new_object();
    ed_set(msg,"method",method);
    ed_set(msg,"path",path);
    json_object_object_add(msg,"body",body);
    g_queue_push_tail(&av.writes,msg);
}
static void av_cancel(void) {
    while (!g_queue_is_empty(&av.writes)) json_object_put(g_queue_pop_head(&av.writes));
}
static void av_next(void) {
    json_object *msg = g_queue_pop_head(&av.writes);
    if (!msg) return;
    av.busy = TRUE;
    gtk_widget_set_sensitive(av.body,FALSE);
    av_info("Applying changes…");
    send_request("api","agents:action",msg);
}
static void av_land(json_object *item) {
    g_autofree char *path = g_strdup_printf("/api/items/%d/land",intfield(item,"id"));
    av_queue("POST",path,json_object_new_object());
}
static gboolean av_confirm(const char *text, const char *action) {
    if (av.writes.length < 6 && strlen(text) < 500) return ed_confirm(window,text,action);
    GtkWidget *box, *d = ed_dialog("Confirm changes",action,&box);
    gtk_dialog_set_default_response(GTK_DIALOG(d),GTK_RESPONSE_CANCEL);
    activity_text(box,text,300);
    gboolean ok = ed_show(d) == GTK_RESPONSE_OK;
    gtk_widget_destroy(d);
    return ok;
}
static void av_action(GtkWidget *btn, gpointer ptr) {
    json_object *row = ptr, *item = AV_GET(row,"item"), *run = AV_GET(row,"run");
    int id = intfield(item,"id");
    const char *act = g_object_get_data(G_OBJECT(btn),"av-action");
    if (!strcmp(act,"open")) { reveal_item(id); return; }
    if (!strcmp(act,"activity")) { activity_fetch("events",intfield(run,"id")); return; }
    if (!strcmp(act,"diff")) { activity_fetch("diff",id); return; }
    if (!strcmp(act,"pr") || !strcmp(act,"desktop")) {
        gboolean pr = !strcmp(act,"pr");
        const char *url = pr ? strfield(AV_GET(row,"pr"),"url") : strfield(run,"desktop");
        if (!pr && !*url) url = strfield(item,"desktop");
        if (!g_str_has_prefix(url,pr ? "https://" : "claude://")) return;
        g_autoptr(GError) err = NULL;
        if (!gtk_show_uri_on_window(GTK_WINDOW(window),url,GDK_CURRENT_TIME,&err)) av_info(err->message);
        return;
    }
    if (av.busy || av.confirming) return;
    g_autoptr(GString) ask = g_string_new("");
    if (!strcmp(act,"stop")) {
        g_string_append_printf(ask,"Stop the agent on “%s” and everything it started?",strfield(item,"title"));
        g_autofree char *path = g_strdup_printf("/api/runs/%d/stop",intfield(run,"id"));
        av_queue("POST",path,json_object_new_object());
    } else if (!strcmp(act,"retry")) {
        g_string_append_printf(ask,"Start another agent on “%s”?",strfield(item,"title"));
        json_object *body = json_object_new_object();
        json_object_object_add(body,"item",json_object_new_int(id));
        av_queue("POST","/api/runs",body);
    } else if (!strcmp(act,"land")) {
        const char *branch = strfield(row,"branch");
        g_string_append_printf(ask,"Start an agent to merge “%s”?",*branch ? branch : strfield(item,"title"));
        av_land(item);
    } else if (!strcmp(act,"clean")) {
        json_object *list = AV_GET(av.data,"ready");
        g_string_append(ask,"Start one merge run per clean branch using each project’s rules?\n");
        for (size_t i = 0; i < ed_count(list); i++) {
            json_object *x = ed_at(list,i);
            if (!av_clean(x)) continue;
            av_land(AV_GET(x,"item"));
            g_string_append_printf(ask,"\n• %s · %s",av_name(AV_GET(x,"item")),strfield(x,"branch"));
        }
    } else {
        gboolean finish = !strcmp(act,"finish"), drop = !strcmp(act,"drop");
        json_object *also = AV_GET(row,"also");
        g_string_append(ask,finish ? "Mark this work as done?" : drop ? "Drop this work? Its branch is missing." :
            "Ask the agent where the work is and move it back to to-do?");
        for (size_t i = 0; i <= ed_count(also); i++) {
            json_object *part = i ? ed_at(also,i-1) : item, *open = AV_GET(i ? part : row,"open");
            if (finish && !open) continue;
            g_string_append_printf(ask,"\n• %s",strfield(part,"title"));
            if (!drop) {
                g_autofree char *text = !finish ?
                    g_strdup_printf("The branch %s is missing. Where is the work for wb-%s? Give its branch, commit or pull request, or do the work again.",strfield(row,"branch"),strfield(part,"ref")) :
                    ed_is(open,"state","in-main") ? g_strdup_printf("Marked done. %s",strfield(open,"found")) :
                    g_strdup_printf("Finished on %s and waiting to be merged.",strfield(row,"branch"));
                json_object *note = json_object_new_object();
                ed_set(note,"text",text);
                g_autofree char *path = g_strdup_printf("/api/items/%d/notes",intfield(part,"id"));
                av_queue("POST",path,note);
            }
            json_object *patch = json_object_new_object();
            ed_set(patch,"status",finish ? "done" : drop ? "dropped" : "todo");
            g_autofree char *path = g_strdup_printf("/api/items/%d",intfield(part,"id"));
            av_queue("PATCH",path,patch);
        }
    }
    av.confirming = TRUE;
    gboolean accept = av_confirm(ask->str,gtk_button_get_label(GTK_BUTTON(btn)));
    av.confirming = FALSE;
    if (accept) av_next(); else av_cancel();
}
static GtkWidget *av_button(GtkWidget *bar, json_object *row, const char *act, const char *text) {
    GtkWidget *btn = button(bar,text,NULL);
    gtk_widget_set_halign(btn,GTK_ALIGN_START);
    g_object_set_data(G_OBJECT(btn),"av-action",(gpointer)act);
    g_signal_connect(btn,"clicked",G_CALLBACK(av_action),row);
    return btn;
}
static void av_open(GtkWidget *btn, gpointer id) { reveal_item(GPOINTER_TO_INT(id)); }
static GtkWidget *av_link(GtkWidget *parent, json_object *item, const char *name) {
    GtkWidget *btn = pack(parent,gtk_button_new(),FALSE);
    gtk_widget_set_name(btn,name);
    g_signal_connect(btn,"clicked",G_CALLBACK(av_open),GINT_TO_POINTER(intfield(item,"id")));
    GtkWidget *inside = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,8);
    gtk_container_add(GTK_CONTAINER(btn),inside);
    return inside;
}
static char *av_time(const char *stamp, gboolean elapsed) {
    g_autoptr(GTimeZone) zone = g_time_zone_new_utc();
    g_autoptr(GDateTime) time = g_date_time_new_from_iso8601(stamp,zone);
    if (!time) return g_strdup(stamp);
    if (!elapsed) {
        g_autoptr(GDateTime) local = g_date_time_to_local(time);
        return g_date_time_format(local,"%d %b  %H:%M");
    }
    gint64 minutes = MAX(0,g_get_real_time()/G_USEC_PER_SEC - g_date_time_to_unix(time))/60;
    if (minutes >= 60) return g_strdup_printf("%ld h %ld min",(long)(minutes/60),(long)(minutes%60));
    return minutes ? g_strdup_printf("%ld min",(long)minutes) : g_strdup("Just started");
}
static void av_finished(GtkWidget *box, json_object *row) {
    json_object *item = AV_GET(row,"item");
    GtkWidget *entry = group(box,"av-finished",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    GtkWidget *line = av_link(entry,item,"av-logline");
    gtk_box_set_child_packing(GTK_BOX(entry),gtk_widget_get_parent(line),TRUE,TRUE,0,GTK_PACK_START);
    g_autofree char *when = av_time(strfield(row,"done_at"),FALSE);
    gtk_widget_set_size_request(av_text(line,"av-meta",when,1,FALSE),90,-1);
    gtk_widget_set_size_request(av_text(line,"av-meta",av_name(item),1,FALSE),95,-1);
    GtkWidget *words = group(line,"av-words",GTK_ORIENTATION_VERTICAL,3,TRUE);
    av_text(words,"av-title",strfield(item,"title"),2,FALSE);
    if (*strfield(row,"outcome")) av_text(words,"av-meta",strfield(row,"outcome"),2,FALSE);
    json_object *pics = AV_GET(row,"pics");
    if (ed_count(pics)) pack(entry,preview_thumb(pics),FALSE);
    if (AV_GET(row,"merged") || *strfield(row,"branch")) {
        gboolean merged = intfield(row,"merged");
        GtkWidget *state = av_text(entry,merged ? "av-done" : "av-meta",merged ? "Merged" : AV_GET(row,"merged") ? "Not merged" : "Unknown",1,FALSE);
        gtk_widget_set_valign(state,GTK_ALIGN_CENTER);
    }
}
static void av_card(GtkWidget *box, json_object *row, int lane) {
    json_object *item = AV_GET(row,"item"), *run = AV_GET(row,"run"), *diff = AV_GET(row,"diff");
    json_object *also = AV_GET(row,"also"), *again = AV_GET(row,"again"), *land = AV_GET(row,"land");
    gboolean owner = !intfield(board_data,"member");
    GtkWidget *card = group(box,lane == AV_RUNNING ? "av-live" : "av-card",GTK_ORIENTATION_VERTICAL,5,FALSE);
    GtkWidget *title = av_link(card,item,"av-link");
    av_text(title,"av-title",strfield(item,"title"),2,TRUE);
    if (*strfield(item,"member_touched") && owner) {
        g_autofree char *changed = g_strdup_printf("Changed by %s. An agent needs your approval.",strfield(item,"member_touched"));
        av_text(card,"av-warn",changed,2,FALSE);
    }
    int left = AV_GET(row,"open") != NULL;
    for (size_t i = 0; i < ed_count(also); i++) {
        json_object *other = ed_at(also,i);
        if (AV_GET(other,"open")) left++;
        if (i == 3) {
            g_autofree char *count = g_strdup_printf("%zu more on this branch",ed_count(also)-i);
            GtkWidget *exp = pack(card,gtk_expander_new(count),FALSE);
            box = gtk_box_new(GTK_ORIENTATION_VERTICAL,3);
            gtk_container_add(GTK_CONTAINER(exp),box);
        }
        GtkWidget *link = av_link(i < 3 ? card : box,other,"av-also");
        av_text(link,"av-meta",strfield(other,"title"),1,TRUE);
        if (!ed_is(other,"status","done")) av_text(link,"av-warn",strfield(other,"status"),1,FALSE);
    }
    GtkWidget *meta = group(card,"av-fields",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
    g_autofree char *project = g_strdup_printf("%s   ·   wb-%s",av_name(item),strfield(item,"ref"));
    av_text(meta,"av-meta",project,1,TRUE);
    if (lane == AV_RUNNING) {
        g_autofree char *elapsed = av_time(strfield(row,"started_at"),TRUE);
        GtkWidget *clock = av_text(meta,"av-running",elapsed,1,FALSE);
        g_object_set_data_full(G_OBJECT(clock),"since",g_strdup(strfield(row,"started_at")),g_free);
        av.timers = g_slist_prepend(av.timers,clock);
    }
    const char *branch = strfield(row,"branch");
    if (*branch) av_text(card,"av-code",branch,1,FALSE);
    if (lane == AV_READY) {
        if (AV_GET(row,"open") && ed_is(AV_GET(row,"open"),"state","in-main"))
            av_text(card,"av-done",strfield(AV_GET(row,"open"),"found"),2,FALSE);
        else if (*strfield(row,"unknown")) av_text(card,"av-warn",strfield(row,"unknown"),2,FALSE);
        else if (diff) {
            int files = intfield(diff,"files"), count = intfield(diff,"ahead");
            g_autofree char *changes = g_strdup_printf("%d commit%s · %d file%s   +%d  −%d",count,count==1?"":"s",files,
                files==1?"":"s",intfield(diff,"added"),intfield(diff,"removed"));
            av_text(card,"av-meta",changes,1,FALSE);
            if (*strfield(diff,"last")) av_text(card,"av-meta",strfield(diff,"last"),1,FALSE);
            if (AV_GET(diff,"clean") && !intfield(diff,"clean")) {
                g_autofree char *warning = g_strdup_printf("Conflicts with %s",strfield(row,"base"));
                av_text(card,"av-error",warning,1,FALSE);
            }
        } else if (*strfield(row,"outcome")) av_text(card,"av-meta",strfield(row,"outcome"),2,FALSE);
        if (!left && !intfield(land,"allowed") && *strfield(land,"why")) av_text(card,"av-warn",strfield(land,"why"),2,FALSE);
        json_object *pr = AV_GET(row,"pr");
        if (pr) {
            const char *status = ed_is(pr,"checks","failing") ? "checks failing" : ed_is(pr,"checks","pending") ? "checks running" :
                intfield(pr,"draft") ? "draft" : strfield(pr,"state");
            g_autofree char *text = g_strdup_printf("PR #%d · %s",intfield(pr,"number"),status);
            if (g_str_has_prefix(strfield(pr,"url"),"https://")) av_button(card,row,"pr",text);
            else av_text(card,"av-meta",text,1,FALSE);
        }
    }
    if (lane == AV_RUNNING) {
        json_object *event = AV_GET(row,"event");
        const char *said = event ? strfield(event,"text") : strfield(row,"note");
        if (*said) av_text(card,ed_is(event,"kind","tool") ? "av-code" : "av-meta",said,2,FALSE);
        if (*strfield(run,"desktop") || *strfield(item,"desktop")) av_button(card,row,"desktop","Open in Claude Desktop");
    }
    if (lane == AV_STUCK) {
        av_text(card,strstr(strfield(row,"reason"),"failed") ? "av-error" : "av-warn",strfield(row,"why"),3,FALSE);
        if (!intfield(again,"allowed") && *strfield(again,"why")) av_text(card,"av-meta",strfield(again,"why"),2,FALSE);
    }
    GtkWidget *bar = group(card,"av-actions",GTK_ORIENTATION_HORIZONTAL,5,FALSE);
    GtkWidget *primary = NULL;
    if (lane == AV_RUNNING && intfield(run,"id") && !*strfield(run,"ended_at") &&
            (owner || ed_is(run,"person",strfield(board_data,"person")))) av_button(bar,row,"stop","Stop");
    if (lane == AV_READY) {
        if (left) primary = av_button(bar,row,"finish","Mark finished");
        else if (owner && intfield(land,"allowed")) primary = av_button(bar,row,"land","Merge it");
        if (diff) av_button(bar,row,"diff","Changes");
    }
    if (lane == AV_LOST) {
        if (owner) av_button(bar,row,"ask","Ask the agent");
        av_button(bar,row,"drop","Drop");
    }
    if (lane == AV_STUCK && intfield(again,"allowed")) {
        gboolean merge = ed_is(again,"kind","land");
        if (!merge || owner) av_button(bar,row,merge ? "land" : "retry",merge ? "Merge again" : "Run again");
    }
    if (primary) gtk_widget_set_name(primary,"primary");
    if (intfield(run,"id")) av_button(bar,row,"activity","Activity");
    av_button(bar,row,"open","Open");
}
static void av_more(GtkWidget *widget, gpointer lane) {
    int k = GPOINTER_TO_INT(lane);
    av.show[k] += k == AV_FINISHED ? 25 : 12;
    av_draw();
}
static int av_priority(json_object *row) {
    const char *reasons[] = {"failed","land-failed","stopped","land-stopped","no-sign-of-life","waiting"};
    for (int i = 0; i < G_N_ELEMENTS(reasons); i++) if (ed_is(row,"reason",reasons[i])) return i;
    return G_N_ELEMENTS(reasons);
}
static gint av_order(gconstpointer a, gconstpointer b) {
    return av_priority(*(json_object *const *)a) - av_priority(*(json_object *const *)b);
}
static void av_lane(GtkWidget *box, int lane, GPtrArray *rows, int clean) {
    const char *names[] = {"Running now","Waiting to be merged","Stuck","Lost","Finished","Waiting for your answer"};
    const char *empty[] = {"No agent is running","Nothing waits to be merged","Nothing is stuck","","Nothing finished in this period"};
    GtkWidget *header = group(box,"av-header",GTK_ORIENTATION_HORIZONTAL,7,FALSE);
    if (lane == AV_RUNNING) av_text(header,rows->len ? "av-running" : "av-meta","●",1,FALSE);
    if (lane <= AV_STUCK && clean && !intfield(board_data,"member")) gtk_widget_set_size_request(header,-1,30);
    av_text(header,"av-heading",names[lane],1,FALSE);
    g_autofree char *count = g_strdup_printf("%u",rows->len);
    av_text(header,"av-meta",rows->len ? count : "",1,TRUE);
    if (lane == AV_LOST) av_text(box,"av-meta","The branch is gone and the main branch has no commit naming the item.",3,FALSE);
    if (lane == AV_READY && clean && !intfield(board_data,"member")) {
        g_autofree char *text = g_strdup_printf("Land %d clean",clean);
        av_button(header,NULL,"clean",text);
    }
    if (!rows->len) {
        GtkWidget *blank = group(box,"av-empty",GTK_ORIENTATION_VERTICAL,4,FALSE);
        gtk_label_set_xalign(GTK_LABEL(av_text(blank,"av-meta",empty[lane],2,FALSE)),0.5);
        const char *help = lane == AV_RUNNING ? "Start an agent from a to-do item or send one with your answer." :
            lane == AV_READY ? "Branches appear here when work is complete and ready to merge." : "";
        if (*help) {
            GtkWidget *hint = av_text(blank,"av-hint",help,3,FALSE);
            gtk_label_set_xalign(GTK_LABEL(hint),0.5);
            gtk_label_set_justify(GTK_LABEL(hint),GTK_JUSTIFY_CENTER);
        }
        return;
    }
    if (lane == AV_STUCK) g_ptr_array_sort(rows,av_order);
    for (guint i = 0; i < MIN(rows->len,av.show[lane]); i++) {
        json_object *row = g_ptr_array_index(rows,i);
        if (lane == AV_FINISHED) av_finished(box,row);
        else if (lane == AV_WAITS) {
            json_object *item = AV_GET(row,"item");
            av_text(av_link(box,item,"av-also"),"av-meta",strfield(item,"title"),2,TRUE);
        } else av_card(box,row,lane);
    }
    if (rows->len > av.show[lane]) {
        g_autofree char *text = g_strdup_printf("Show %u more",MIN(rows->len - av.show[lane],lane == AV_FINISHED ? 25 : 12));
        GtkWidget *more = button(box,text,NULL);
        g_signal_connect(more,"clicked",G_CALLBACK(av_more),GINT_TO_POINTER(lane));
    }
}
static void av_arrange(GtkWidget *widget, GtkAllocation *rect, gpointer unused) {
    if (!av.lanes) return;
    gboolean wide = rect->width >= 820 * MAX(shell.zoom,100) / 100;
    gtk_orientable_set_orientation(GTK_ORIENTABLE(av.lanes),wide ? GTK_ORIENTATION_HORIZONTAL : GTK_ORIENTATION_VERTICAL);
    gtk_box_set_homogeneous(GTK_BOX(av.lanes),wide);
}
static void av_draw(void) {
    if (!av.data || !av.active) return;
    av.lanes = NULL;
    g_clear_pointer(&av.timers,g_slist_free);
    av_clear(av.body);
    GPtrArray *lists[AV_N];
    int clean = 0;
    for (int k = 0; k < AV_N; k++) {
        lists[k] = g_ptr_array_new();
        json_object *a = AV_GET(av.data,av_keys[k]);
        for (size_t n = 0; n < ed_count(a); ++n) {
            json_object *row = ed_at(a,n);
            if (!av_matches(row)) continue;
            if (k == AV_READY && av_clean(row)) clean++;
            g_ptr_array_add(lists[k],row);
        }
    }
    g_autoptr(GString) summary = g_string_new("");
    g_string_append_printf(summary,"%u running  ·  %u waiting to be merged",lists[AV_RUNNING]->len,lists[AV_READY]->len);
    if (lists[AV_LOST]->len) g_string_append_printf(summary,"  ·  %u lost",lists[AV_LOST]->len);
    g_string_append_printf(summary,"  ·  %u stuck  ·  %u finished",lists[AV_STUCK]->len,lists[AV_FINISHED]->len);
    gtk_label_set_text(GTK_LABEL(av.summary),summary->str);
    gtk_widget_set_tooltip_text(av.summary,summary->str);
    json_object *limits = AV_GET(av.data,"limits");
    for (size_t i = 0; i < ed_count(limits); i++) av_text(av.body,"av-meta",json_object_get_string(ed_at(limits,i)),2,FALSE);
    av.lanes = group(av.body,"av-lanes",GTK_ORIENTATION_HORIZONTAL,16,FALSE);
    GtkAllocation rect;
    gtk_widget_get_allocation(av.root,&rect);
    av_arrange(av.root,&rect,NULL);
    for (int k = AV_RUNNING; k <= AV_STUCK; k++) {
        GtkWidget *lane = group(av.lanes,"av-lane",GTK_ORIENTATION_VERTICAL,8,TRUE);
        av_lane(lane,k,lists[k],clean);
        if (k == AV_READY && lists[AV_LOST]->len) av_lane(lane,AV_LOST,lists[AV_LOST],0);
        if (k == AV_STUCK && lists[AV_WAITS]->len) av_lane(lane,AV_WAITS,lists[AV_WAITS],0);
    }
    GtkWidget *log = group(av.body,"av-log",GTK_ORIENTATION_VERTICAL,0,FALSE);
    av_lane(log,AV_FINISHED,lists[AV_FINISHED],0);
    g_autofree char *since = av_time(strfield(av.data,"since"),FALSE);
    if (*since) {
        g_autofree char *s = g_strdup_printf("Since %s",since);
        av_text(log,"av-foot",s,1,FALSE);
    }
    for (int k = 0; k < AV_N; k++) g_ptr_array_unref(lists[k]);
    gtk_widget_show_all(av.body);
}
static void av_load(void) {
    if (!av.active || av.loading || av.busy || av.confirming) return;
    av.loading = TRUE;
    gtk_widget_set_sensitive(av.refresh,FALSE);
    g_autoptr(GDateTime) time = g_date_time_new_from_unix_utc(av.since);
    g_autofree char *date = g_date_time_format(time,"%Y-%m-%dT%H:%M:%SZ");
    g_autofree char *path = g_strconcat("/api/agents?project=*&since=",date,NULL);
    g_autofree char *tag = g_strdup_printf("agents:list:%u",++av.serial);
    request_api(tag,"GET",path,NULL);
}
static gboolean av_tick(gpointer unused) {
    if (gtk_widget_get_mapped(av.root)) {
        for (GSList *p = av.timers; p; p = p->next) {
            g_autofree char *age = av_time(g_object_get_data(G_OBJECT(p->data),"since"),TRUE);
            gtk_label_set_text(GTK_LABEL(p->data),age);
        }
        av_load();
    }
    return G_SOURCE_CONTINUE;
}
static void av_filter(GtkComboBox *combo, gpointer unused) {
    if (av.filtering) return;
    for (int k = 0; k < AV_N; k++) av.show[k] = k == AV_FINISHED ? 25 : 6;
    av_draw();
}
static void agents_view_project(const char *slug) {
    av.filtering = TRUE;
    GtkComboBoxText *list = GTK_COMBO_BOX_TEXT(av.project);
    gtk_combo_box_text_remove_all(list);
    gtk_combo_box_text_append(list,"","All projects");
    json_object *projects = AV_GET(board_data,"projects");
    json_object_put(av.projects);
    av.projects = json_object_get(projects);
    av.member = intfield(board_data,"member");
    for (size_t i = 0; i < ed_count(projects); ++i) {
        json_object *p = ed_at(projects,i);
        const char *name = strfield(p,"slug");
        if (!*strfield(p,"archived_at") && (nav_in_group(name) || !g_strcmp0(name,slug)))
            gtk_combo_box_text_append(list,name,strfield(p,"name"));
    }
    GtkComboBox *combo = GTK_COMBO_BOX(list);
    if (!slug || !gtk_combo_box_set_active_id(combo,slug)) gtk_combo_box_set_active(combo,0);
    av.filtering = FALSE;
    av_filter(combo,NULL);
    if (av.data) nav_agent_count(av.data);
}
static void agents_view_update(void) {
    if (!av.active || (av.member == intfield(board_data,"member") &&
        av.projects && json_object_equal(av.projects,AV_GET(board_data,"projects")))) return;
    g_autofree char *slug = g_strdup(gtk_combo_box_get_active_id(GTK_COMBO_BOX(av.project)));
    agents_view_project(slug);
}
static void agents_view_active(gboolean visible) {
    if (av.active == visible) return;
    av.active = visible;
    gint64 now = g_get_real_time()/G_USEC_PER_SEC;
    const char *instance = g_getenv("WB_NATIVE_INSTANCE");
    g_autofree char *scope = g_strconcat("Agents-",instance ? instance : "default",NULL);
    if (!visible) {
        av.serial++;
        av.loading = FALSE;
        g_source_remove(av.timer);
        av.timer = 0;
        av.lanes = NULL;
        g_clear_pointer(&av.timers,g_slist_free);
        av_clear(av.body);
        json_object_put(av.data);
        av.data = NULL;
        json_object_put(av.projects);
        av.projects = NULL;
        if (shell.prefs) g_key_file_set_int64(shell.prefs,scope,"last",now);
        return;
    }
    gint64 last = shell.prefs ? g_key_file_get_int64(shell.prefs,scope,"last",NULL) : 0;
    av.since = shell.prefs ? g_key_file_get_int64(shell.prefs,scope,"since",NULL) : 0;
    if (!av.since || now-last > 3600) av.since = last ? last : now-86400;
    av.since = CLAMP(av.since,now-7*86400,now);
    if (shell.prefs) {
        g_key_file_set_int64(shell.prefs,scope,"since",av.since);
        g_key_file_set_int64(shell.prefs,scope,"last",now);
    }
    agents_view_update();
    gtk_label_set_text(GTK_LABEL(av.summary),"Loading agents…");
    av_info(av.busy ? "Applying changes…" : "");
    av_load();
    av.timer = g_timeout_add_seconds(5,av_tick,NULL);
}
static void agents_view_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!strcmp(tag,"agents:action")) {
        if (!av.busy) return;
        if (!ok && data && choose_computer(window,tag,data)) return;
        if (ok && !g_queue_is_empty(&av.writes)) { av_next(); return; }
        av_cancel();
        av.busy = FALSE;
        gtk_widget_set_sensitive(av.body,TRUE);
        av_info(ok ? "Updated." : error);
        if (!av.active) feedback(ok ? "Updated." : error);
        av_load();
        return;
    }
    if (!av.active || !g_str_has_prefix(tag,"agents:list:") || g_ascii_strtoull(tag+12,NULL,10) != av.serial) return;
    av.loading = FALSE;
    gtk_widget_set_sensitive(av.refresh,TRUE);
    if (av.confirming || av.busy) return;
    if (!ok || !json_object_is_type(data,json_type_object)) {
        av.offline = TRUE;
        av_info(ok ? "The board returned an invalid response." : error);
        if (!av.data) gtk_label_set_text(GTK_LABEL(av.summary),"Agents unavailable");
        return;
    }
    if (av.offline) { av_info(""); av.offline = FALSE; }
    nav_agent_count(data);
    if (av.data && json_object_equal(data,av.data)) return;
    json_object_put(av.data);
    av.data = json_object_get(data);
    av_draw();
}
static void av_permissions(void) { panel_load(PERMISSIONS); }
static GtkWidget *agents_view_new(void) {
    av.root = gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
    GtkWidget *wrap = gtk_box_new(GTK_ORIENTATION_VERTICAL,16);
    gtk_widget_set_name(wrap,"av");
    scroller(av.root,wrap);
    GtkWidget *bar = group(wrap,"av-bar",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    av.summary = av_text(bar,"av-summary","Loading agents…",2,TRUE);
    av.project = pack(bar,gtk_combo_box_text_new(),FALSE);
    gtk_widget_set_tooltip_text(av.project,"Filter agents by project");
    g_autoptr(GList) cells = gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(av.project));
    if (cells) g_object_set(cells->data,"ellipsize",PANGO_ELLIPSIZE_END,"width-chars",14,NULL);
    g_signal_connect(av.project,"changed",G_CALLBACK(av_filter),NULL);
    button(bar,"Permissions",G_CALLBACK(av_permissions));
    av.refresh = button(bar,"Refresh",G_CALLBACK(av_load));
    av.info = av_text(wrap,"av-warn","",2,FALSE);
    gtk_widget_set_no_show_all(av.info,TRUE);
    av.body = group(wrap,"av-body",GTK_ORIENTATION_VERTICAL,16,FALSE);
    g_signal_connect(av.root,"size-allocate",G_CALLBACK(av_arrange),NULL);
    return av.root;
}
#undef AV_GET
