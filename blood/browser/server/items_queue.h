// Queue hints are computed from the brief only. Never assign a guessed
// duration or turn a wait, deadline or refresh interval into an estimate.
static gboolean mentions(const char *text,const char *pattern) {
    return g_regex_match_simple(pattern,text,G_REGEX_CASELESS|G_REGEX_MULTILINE,0);
}
static const char *place(const char *title,const char *body) {
    #define AT_PLACE "^\\s*(?:[-*]\\s+)?\\**where\\s*:?\\**\\s*:?\\s*"
    if(mentions(body,AT_PLACE "(phone|tablet|mobile|device)")) return "phone";
    if(mentions(body,AT_PLACE "(computer|desk|laptop|pc|browser)")) return "computer";
    if(mentions(body,AT_PLACE "(someone|somebody|people|person|away|out)")) return "people";
    #undef AT_PLACE
    if(mentions(title,"\\b(accountant|lawyer|notary|principal|proofread(?:er|ing)?|native (?:speaker|chanter)|reviewed by|recruit|invite your|get the printed|hand to someone|ask (?:the|your|a) \\p{L}+)|λογιστ|δικηγόρ|διευθυντ")) return "people";
    if(mentions(title,"\\b(on (?:the|your|a) (?:phone|tablet|iphone|pixel|xiaomi|android)|phone|tablet|iphone|ipad|photograph|two devices|both devices|testflight|play license|from play|preview app|dev app)\\b|κινητό")) return "phone";
    if(mentions(title,"\\b(linux|ubuntu|windows|macos|appimage|desktop|terminal|console|on (?:your|a|the|this) (?:computer|pc))\\b")) return "computer";
    g_autofree char *opening=g_utf8_substring(body,0,MIN(500,g_utf8_strlen(body,-1)));
    if(mentions(opening,"\\b(a job to hand to someone|finding (?:one|the people) is yours|waiting on: an? )")) return "people";
    if(mentions(opening,"\\b(needs your phone|on (?:the|your) (?:phone|tablet|iphone|pixel)|on both devices|open (?:the )?\\p{L}+ (?:dev|preview)\\b|preview app|dev app|testflight|installing the test build|photo of)\\b") &&
        !mentions(opening,"\\bon (?:your|a|the) computer\\b")) return "phone";
    return "computer";
}
static Json *duration(const char *body) {
    #define AMOUNT "(half an|an?|one|two|three|four|five|six|ten|fifteen|twenty|thirty|\\d+(?:[.,]\\d+)?)(?:\\s*(?:–|-|to)\\s*(\\d+))?\\s*(minutes?|mins?|hours?|h)\\b"
    static const char *patterns[]={
        "^\\s*(?:[-*]\\s+)?\\**takes\\s*:?\\**\\s*:?\\s*()[^\\n]*?" AMOUNT,
        "(within|after|every|wait|for|last|past)?\\s*\\b(?:takes?|about|around|~)\\s*(?:takes?|about|around|~)?\\s*" AMOUNT
    };
    #undef AMOUNT
    static const char *words[]={"a","an","one","two","three","four","five","six","ten","fifteen","twenty","thirty","half an"};
    static const double values[]={1,1,1,2,3,4,5,6,10,15,20,30,.5};
    for(size_t p=0;p<G_N_ELEMENTS(patterns);p++) {
        g_autoptr(GRegex) pattern=g_regex_new(patterns[p],G_REGEX_CASELESS|G_REGEX_MULTILINE,0,NULL);
        g_autoptr(GMatchInfo) m=NULL;
        g_regex_match(pattern,body,0,&m);
        while(g_match_info_matches(m)) {
            g_autofree char *ignored=g_match_info_fetch(m,1);
            if(*ignored) { g_match_info_next(m,NULL); continue; }
            g_autofree char *v=g_match_info_fetch(m,2),*last=g_match_info_fetch(m,3),*unit=g_match_info_fetch(m,4);
            char *comma=strchr(v,',');
            if(comma) *comma='.';
            double n=g_ascii_strtod(*last?last:v,NULL);
            for(size_t k=0;!*last && k<G_N_ELEMENTS(words);k++) if(!g_ascii_strcasecmp(v,words[k])) n=values[k];
            if(g_ascii_tolower(unit[0])=='h') n*=60;
            return n<G_MAXINT?NUM((int)(n+.5)):NULL;
        }
    }
    return NULL;
}
static char *clip_summary(const char *start) {
    g_autofree char *head=g_utf8_substring(start,0,301);
    g_autoptr(GRegex) pattern=g_regex_new("[.!?…][\"'”’)\\]]*(?=\\s|$)",0,0,NULL);
    g_autoptr(GMatchInfo) m=NULL;
    int end=0;
    g_regex_match(pattern,head,0,&m);
    while(g_match_info_matches(m)) {
        int n;
        g_match_info_fetch_pos(m,0,NULL,&n);
        if(g_utf8_strlen(head,n)<=300) end=n;
        g_match_info_next(m,NULL);
    }
    if(end && g_utf8_strlen(head,end)>=105) return g_strndup(head,end);
    *g_utf8_offset_to_pointer(head,299)=0;
    char *space=strrchr(head,' ');
    if(space && g_utf8_strlen(head,space-head)>150) *space=0;
    g_strchomp(head);
    char *tail=g_utf8_find_prev_char(head,head+strlen(head));
    if(tail && strstr(",;:–—-",tail)) *tail=0;
    return g_strconcat(head,"…",NULL);
}
static void brief(Json *item,const char *body) {
    g_autofree char *text=trim(body);
    g_auto(GStrv) blocks=g_regex_split_simple("\\r?\\n\\s*\\n",text,0,0);
    for(char **b=blocks;*b;b++) {
        char *start=g_strstrip(*b);
        if(g_str_has_prefix(start,"\x60\x60\x60")) continue;
        while(*start=='#') {
            size_t n=strspn(start,"#");
            if(n>6 || !g_ascii_isspace(start[n])) break;
            char *nl=strchr(start,'\n');
            if(!nl) { start+=strlen(start); break; }
            start=g_strchug(nl+1);
        }
        if(!*start || mentions(start,"\\A!\\[[^\\]]*\\]\\([^)]*\\)\\z")) continue;
        gboolean cut=g_utf8_strlen(start,-1)>300;
        if(cut && mentions(start,"\\A(?:[-*]|\\d+[.)])\\s")) {
            char *stop=g_utf8_offset_to_pointer(start,300);
            if(*stop=='\n') *stop=0;
            else {
                char *last=g_strrstr_len(start,stop-start,"\n");
                if(last) *last=0;
            }
        }
        g_autofree char *opening=g_utf8_strlen(start,-1)>300?clip_summary(start):g_strdup(start);
        PUT(item,"summary",STR(opening)); PUT(item,"more",BOOL(cut || b[1]));
        return;
    }
    PUT(item,"summary",STR("")); PUT(item,"more",BOOL(*text!=0));
}
