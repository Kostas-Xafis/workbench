// Exercise the native organization switch without connecting to a board.
#include "../blood/desktop/gtk.c"

static void fixture(const char *json) {
    json_object_put(board_data);
    board_data = json_tokener_parse(json);
    g_assert_nonnull(board_data);
    nav_draw_projects(nav_scope_index());
}
static void pick(guint index) {
    GtkMenu *menu = gtk_menu_button_get_popup(GTK_MENU_BUTTON(scope.picker));
    g_autoptr(GList) entries = gtk_container_get_children(GTK_CONTAINER(menu));
    gtk_menu_item_activate(GTK_MENU_ITEM(g_list_nth_data(entries,index)));
}
static void check_count(GtkWidget *label,const char *expected) {
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(label)),==,expected);
}
int main(int argc, char **argv) {
    g_assert_cmpint(argc,==,2);
    g_assert_cmpint(desk_start(1),==,1);
    desk_frame(gtk_window_new(GTK_WINDOW_TOPLEVEL),gtk_stack_new());
    GtkWidget *root = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,0);
    gtk_container_add(GTK_CONTAINER(window),root);
    desk_sidebar(pack(root,gtk_box_new(GTK_ORIENTATION_VERTICAL,2),FALSE));
    pack(root,pages,TRUE);
    gtk_stack_add_named(GTK_STACK(pages),gtk_label_new("Sample"),"work");
    shell.prefs = g_key_file_new();
    shell.file = argv[1];
    gtk_widget_show_all(window);
    // Without organizations the switch stays hidden and even ungrouped jobs show.
    fixture("{'projects':[{'slug':'demo','name':'Demo'}]}");
    g_assert_false(gtk_widget_get_visible(scope.picker));
    g_assert_true(nav_in_group(""));
    g_assert_false(nav_scope_index());

    fixture("{'orgs':[{'slug':'design','name':'Design'}],"
        "'projects':[{'slug':'one','name':'One','org':'design'},"
                    "{'slug':'two','name':'Two','org':'removed'},"
                    "{'slug':'closed','name':'Closed','org':'design','archived_at':'yesterday'}],"
        "'items':[{'id':1,'project':'one','kind':'decision','mine':true},"
                 "{'id':2,'project':'two','kind':'check','mine':true},"
                 "{'id':3,'project':'one','kind':'review','mine':true},"
                 "{'id':4,'project':'two','kind':'notice','mine':true}]}");
    nav_mount(&nav.inbox,"inbox",inbox_view_new);
    gtk_stack_set_visible_child_name(GTK_STACK(pages),"inbox");
    inbox_view_reply("inbox:queue:0",TRUE,board_data,"");
    g_assert_true(gtk_widget_get_visible(scope.picker));
    // Reviews count toward the Inbox badge. Notices do not.
    check_count(nav.badge,"3");
    g_autoptr(GList) list = gtk_container_get_children(GTK_CONTAINER(nav.projects));
    g_assert_cmpint(g_list_length(list),==,4);
    gtk_button_clicked(GTK_BUTTON(list->data));
    g_autoptr(GList) folded = gtk_container_get_children(GTK_CONTAINER(nav.projects));
    g_assert_cmpint(g_list_length(folded),==,3);
    check_count(g_object_get_data(G_OBJECT(folded->data),"count"),"2");

    pick(1);
    g_assert_cmpstr(nav_group_id(),==,"org:design");
    g_assert_true(nav_in_group("one"));
    g_assert_false(nav_in_group("two"));
    g_assert_false(nav_in_group(""));
    g_assert_cmpint(ib.selected,==,1);
    check_count(nav.badge,"2");
    g_autoptr(GKeyFile) saved = g_key_file_new();
    g_assert_true(g_key_file_load_from_file(saved,shell.file,G_KEY_FILE_NONE,NULL));
    g_autofree char *selected = g_key_file_get_string(saved,scope.prefs,"selected",NULL);
    g_assert_cmpstr(selected,==,"org:design");
    g_assert_true(g_key_file_get_boolean(saved,scope.prefs,"org:design",NULL));

    lv.data = json_tokener_parse("{'done':[{'project':'two','done_at':'2026-01-01'},"
        "{'project':'one','done_at':'2026-01-02','pics':[{'id':6}]}]}");
    cu_start();
    g_assert_true(cu.hidden);
    g_assert_cmpuint(cu.items,==,1);
    g_assert_cmpint(intfield(ed_at(cu_pics(),0),"id"),==,6);
    cu_clear();
    json_object_put(lv.data);
    lv.data = NULL;

    json_object *trackers = json_tokener_parse("[{'level':'warn','project':'one','title':'Builds'},"
        "{'level':'bad','project':'closed'},{'level':'warn','project':'two'},"
        "{'level':'bad','title':'Actions','reading':{'meters':[{'value':1},"
        "{'value':1800,'max':2000,'level':'bad'}]}}]");
    nav_reply("nav:trackers",TRUE,trackers,"");
    json_object_put(trackers);
    g_autoptr(GList) warnings = gtk_container_get_children(GTK_CONTAINER(nav.warnings));
    g_assert_cmpint(g_list_length(warnings),==,2);
    check_count(g_object_get_data(G_OBJECT(warnings->data),"count"),"1.8K/2K");
    g_assert_cmpstr(g_object_get_data(G_OBJECT(warnings->next->data),"route"),==,"project/one");

    json_object *agents = json_tokener_parse("{'running':[{'item':{'project':'one'}},{'item':{'project':'two'}}]}");
    json_object *jobs = json_tokener_parse("{'devices':[{'running':[{'project':'one'},{}]}],"
        "'github':{'projects':[{'project':'two','running':[{},{}]}]}}");
    nav_agent_count(agents);
    nav_job_count(jobs);
    check_count(nav.running,"1");
    check_count(nav.jobs,"1");
    pick(2);
    g_assert_cmpint(ib.selected,==,2);
    g_assert_true(nav_in_group("two"));
    g_assert_false(nav_in_group("one"));
    g_assert_false(nav_in_group(""));
    nav_job_count(jobs);
    check_count(nav.jobs,"2");
    json_object_put(jobs);
    json_object_put(agents);

    // A previous Personal selection must never hide a member's board.
    fixture("{'member':true,'orgs':[{'slug':'design','name':'Design'}],"
        "'projects':[{'slug':'one','name':'One','org':'design'}]}");
    g_assert_false(nav_scoped());
    g_assert_false(gtk_widget_get_visible(scope.picker));
    fixture("{'member':true,'orgs':[{'slug':'design','name':'Design'},{'slug':'ops','name':'Ops'}],"
        "'projects':[{'slug':'one','name':'One','org':'design'},{'slug':'two','name':'Two','org':'ops'}]}");
    g_assert_true(gtk_widget_get_visible(scope.picker));
    GtkMenu *menu = gtk_menu_button_get_popup(GTK_MENU_BUTTON(scope.picker));
    g_autoptr(GList) options = gtk_container_get_children(GTK_CONTAINER(menu));
    g_assert_cmpint(g_list_length(options),==,3);
    pick(2);
    g_assert_true(nav_in_group("two"));
    fixture("{'orgs':[],'projects':[{'slug':'one','name':'One'}]}");
    g_assert_false(nav_scoped());
    g_assert_true(nav_in_group("one"));
    puts("GTK organization switch, folds, badges, preferences and membership changes passed.");
}
