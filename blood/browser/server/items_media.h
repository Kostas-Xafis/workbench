// Attachment limits and metadata match the page's accepted raster types.
// Decoding and re-encoding happen only in a resource-limited subprocess.
#pragma once
static unsigned be(const guchar *p,int n) {
    unsigned v=0;
    for(int k=0;k<n;k++) v=(v<<8)|p[k];
    return v;
}
static unsigned le(const guchar *p,int n) {
    unsigned v=0;
    while(n) v=(v<<8)|p[--n];
    return v;
}
static const char *image_format(const guchar *p,gsize len,unsigned *width,unsigned *height) {
    if(len>=4 && !memcmp(p,"\x89PNG",4)) {
        if(len>=24 && !memcmp(p+12,"IHDR",4)) { *width=be(p+16,4); *height=be(p+20,4); }
        return "image/png";
    }
    if(len>=4 && !memcmp(p,"GIF8",4)) {
        if(len>=10) { *width=le(p+6,2); *height=le(p+8,2); }
        return "image/gif";
    }
    if(len>=12 && !memcmp(p,"RIFF",4) && !memcmp(p+8,"WEBP",4)) {
        if(len>=30 && !memcmp(p+12,"VP8X",4)) { *width=1+le(p+24,3); *height=1+le(p+27,3); }
        if(len>=30 && !memcmp(p+12,"VP8 ",4)) { *width=le(p+26,2)&16383; *height=le(p+28,2)&16383; }
        if(len>=25 && !memcmp(p+12,"VP8L",4)) {
            unsigned bits=le(p+21,4);
            *width=1+(bits&16383); *height=1+((bits>>14)&16383);
        }
        return "image/webp";
    }
    if(len>=3 && !memcmp(p,"\xff\xd8\xff",3)) {
        size_t k=2;
        while(k<len && p[k]==255) {
            while(k<len && p[k]==255) k++;
            if(k+8>len) break;
            unsigned marker=p[k++];
            if(marker==0xda || marker==0xd9) break;
            if(marker>=0xc0 && marker<=0xcf && marker!=0xc4 && marker!=0xc8 && marker!=0xcc) {
                *width=be(p+k+5,2); *height=be(p+k+3,2); break;
            }
            unsigned size=be(p+k,2);
            if(size<2) break;
            k+=size;
        }
        return "image/jpeg";
    }
    return NULL;
}
static sqlite3_int64 insert_image(const char *id,const char *caption,Json *input) {
    const char *text=field(input,"data");
    if(g_str_has_prefix(text,"data:") && strchr(text,',')) text=strchr(text,',')+1;
    gsize len=0;
    g_autofree guchar *raw=g_base64_decode(text,&len);
    unsigned width=0,height=0;
    const char *type=image_format(raw,len,&width,&height);
    if(!type || len>20*1024*1024) return fail("expected a PNG, JPEG, GIF or WebP of at most 20 MiB");
    const void *data=raw;
    g_autoptr(GBytes) out=NULL;
    if(len>500*1024 && width && height && !EQ(type,"image/gif") && (guint64)width*height<=80000000) {
        double scale=MIN(1.0,2000.0/MAX(width,height));
        int w=MAX(1,(int)(width*scale+.5)),h=MAX(1,(int)(height*scale+.5));
        g_autofree char *sw=g_strdup_printf("%d",w),*sh=g_strdup_printf("%d",h);
        g_autoptr(GBytes) bytes=g_bytes_new_static(raw,len);
        g_autoptr(GSubprocess) child=g_subprocess_new(G_SUBPROCESS_FLAGS_STDIN_PIPE|G_SUBPROCESS_FLAGS_STDOUT_PIPE|G_SUBPROCESS_FLAGS_STDERR_SILENCE,
            NULL,"/proc/self/exe","--image",sw,sh,"85",NULL);
        if(child && g_subprocess_communicate(child,bytes,NULL,&out,NULL,NULL) && g_subprocess_get_successful(child) &&
            out && g_bytes_get_size(out)>0 && g_bytes_get_size(out)<len) {
            data=g_bytes_get_data(out,&len); width=w; height=h; type="image/webp";
        }
    }
    sqlite3_stmt *st=NULL;
    if(sqlite3_prepare_v2(board.db,"INSERT INTO images(item_id,caption,type,size,width,height,data,author) VALUES(?,?,?,?,?,?,?,?)",-1,&st,NULL)!=SQLITE_OK)
        return db_fail();
    sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC);
    sqlite3_bind_text(st,2,caption,-1,SQLITE_STATIC);
    sqlite3_bind_text(st,3,type,-1,SQLITE_STATIC);
    sqlite3_bind_int(st,4,len); sqlite3_bind_int64(st,5,width); sqlite3_bind_int64(st,6,height);
    sqlite3_bind_blob(st,7,data,len,SQLITE_STATIC); sqlite3_bind_text(st,8,req.author,-1,SQLITE_STATIC);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE) return db_fail();
    sqlite3_int64 image=sqlite3_last_insert_rowid(board.db);
    g_autofree char *line=g_strconcat("image added: ",*caption?caption:"no caption",NULL);
    note(id,req.author,line);
    return image;
}
static sqlite3_int64 put_image(const char *id,const char *caption) {
    return insert_image(id,caption,board.body);
}
static void get_image(const char *id) {
    sqlite3_stmt *st=NULL;
    if(sqlite3_prepare_v2(board.db,"SELECT type,data FROM images WHERE id=?",-1,&st,NULL)!=SQLITE_OK) { db_fail(); return; }
    sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC);
    if(sqlite3_step(st)==SQLITE_ROW) {
        const char *type=(const char *)sqlite3_column_text(st,0);
        if(EQ(type,"image/png") || EQ(type,"image/gif") || EQ(type,"image/webp") || EQ(type,"image/jpeg")) {
            set_header("cache-control","private, max-age=86400"); set_header("x-content-type-options","nosniff");
            set_header("content-security-policy","default-src 'none'; style-src 'unsafe-inline'");
            respond_bytes(200,type,sqlite3_column_blob(st,1),sqlite3_column_bytes(st,1));
            req.bytes=TRUE;
        }
    }
    sqlite3_finalize(st);
    if(!req.bytes) { req.status=404; fail("image not found"); }
}
void items_picture(const char *action,size_t n) {
    g_autofree char *caption=trim(field(board.body,"caption"));
    if(n==6 && !memcmp(action,"images",6)) {
        g_autoptr(Json) i=item(req.p[3]);
        if(i && put_image(s(i,"id"),caption)) req.result=detail(s(i,"id"),FALSE);
        return;
    }
    if(EQ(board.method,"GET") || EQ(board.method,"HEAD")) { get_image(req.p[3]); return; }
    g_autoptr(Json) image=one_sql("SELECT item_id,caption FROM images WHERE id=?",req.p[3]);
    if(!image) { fail("image not found"); return; }
    const char *id=s(image,"item_id");
    if(EQ(board.method,"DELETE")) {
        APPLY("DELETE FROM images WHERE id=?",req.p[3]);
        note(id,req.author,"image removed");
    } else if(!EQ(caption,s(image,"caption"))) {
        APPLY("UPDATE images SET caption=? WHERE id=?",caption,req.p[3]);
        g_autofree char *line=g_strconcat("image caption: ",*caption?caption:"no caption",NULL);
        note(id,req.author,line);
    }
    req.result=detail(id,FALSE);
}
