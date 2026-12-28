// Compiled into the opt-in page worker only. Each handed-off surface is
// immutable, so the host may keep displaying it after ACK or renderer exit.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int wb_surface_send(uint32_t generation, uint64_t serial, const unsigned char *bytes, size_t len) {
    if (!len || len > 64u * 1024 * 1024) return 0;
    int socket_fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (socket_fd < 0) return 0;
    struct sockaddr_un dest = {.sun_family=AF_UNIX, .sun_path="/wb-surface.sock"};
    int fd = -1, sent = 0;
    if (connect(socket_fd, (struct sockaddr *)&dest, sizeof dest)) goto out;
    fd = memfd_create("workbench-rgba", MFD_ALLOW_SEALING | MFD_CLOEXEC);
    if (fd < 0) goto out;
    for (size_t pos = 0; pos < len;) {
        ssize_t n = write(fd, bytes + pos, len - pos);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) goto out;
        pos += n;
    }
    if (fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) goto out;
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
    if (fd >= 0) close(fd);
    close(socket_fd);
    return sent;
}
