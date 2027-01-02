// Compiled into the opt-in page worker only.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

// A single-frame stream may reuse its storage after the host acknowledges
// its private copy. Never share that writable mapping with a different cast.
static int slot = -1;
static uint32_t epoch;
static unsigned char *mapping;
static size_t size;

static int reusable(uint32_t generation, uint64_t serial, size_t len) {
    if (slot >= 0 && (serial == 1 || generation != epoch || len != size)) {
        munmap(mapping, size);
        close(slot);
        slot = -1;
    }
    if (slot >= 0) return slot;
    int fd = memfd_create("workbench-rgba", MFD_ALLOW_SEALING | MFD_CLOEXEC);
    if (fd < 0) return -1;
    if (ftruncate(fd, len)) goto fail;
    mapping = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (mapping == MAP_FAILED) goto fail;
    if (fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) {
        munmap(mapping, len);
        goto fail;
    }
    epoch = generation;
    size = len;
    slot = fd;
    return fd;
fail:
    close(fd);
    return -1;
}

int wb_surface_send(uint32_t generation, uint64_t serial, uint32_t reuse, const unsigned char *bytes, size_t len) {
    if (!len || len > 64u * 1024 * 1024) return 0;
    int socket_fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (socket_fd < 0) return 0;
    struct sockaddr_un dest = {.sun_family=AF_UNIX, .sun_path="/wb-surface.sock"};
    int fd = -1, sent = 0;
    if (connect(socket_fd, (struct sockaddr *)&dest, sizeof dest)) goto out;
    if (reuse) fd = reusable(generation, serial, len);
    if (fd >= 0) {
        memcpy(mapping, bytes, len);
    } else {
        fd = memfd_create("workbench-rgba", MFD_ALLOW_SEALING | MFD_CLOEXEC);
        if (fd < 0) goto out;
        for (size_t pos = 0; pos < len;) {
            ssize_t n = write(fd, bytes + pos, len - pos);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) goto out;
            pos += n;
        }
        if (fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) goto out;
    }
    uint64_t tag[2] = {generation, serial};
    struct iovec vec = {.iov_base=tag, .iov_len=sizeof tag};
    union { struct cmsghdr align; char data[CMSG_SPACE(sizeof(int))]; } control = {0};
    struct msghdr msg = {.msg_iov=&vec, .msg_iovlen=1, .msg_control=control.data, .msg_controllen=sizeof control.data};
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof fd);
    memcpy(CMSG_DATA(c), &fd, sizeof fd);
    sent = sendmsg(socket_fd, &msg, MSG_NOSIGNAL) == (ssize_t)sizeof tag;
out:
    if (fd >= 0 && fd != slot) close(fd);
    close(socket_fd);
    return sent;
}
