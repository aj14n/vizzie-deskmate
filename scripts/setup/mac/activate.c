// Hand the one loopback listener owned by launchd to Node.js.
#include <fcntl.h>
#include <launch.h>
#include <stdlib.h>
#include <unistd.h>

int main(void) {
    int *fds = NULL;
    size_t count = 0;
    if (!getuid() || launch_activate_socket("Panel", &fds, &count) || count != 1) return 1;
    if (dup2(fds[0], 3) < 0 || fcntl(3, F_SETFD, 0) < 0) return 1;
    if (fds[0] != 3) close(fds[0]);
    free(fds);
    execl("prepared/node/bin/node", "node", "scripts/setup/panel-agent.mjs", (char *)NULL);
    return 1;
}
