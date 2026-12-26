#include <arpa/inet.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "auth")) {
        puts("{\"loggedIn\":true}");
        return 0;
    }
    puts("{\"type\":\"system\",\"subtype\":\"init\",\"tools\":[\"mcp__orbis__app_places\"],\"mcp_servers\":[{\"name\":\"orbis\"}]}");
    fflush(stdout);
    static char line[262144], answer[524288];
    while (fgets(line, sizeof(line), stdin)) {
        if (strncmp(line, "{\"jsonrpc\":", 11)) continue;
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = htons(4070), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
        if (connect(fd, (void *)&to, sizeof(to))) return 2;
        dprintf(fd,"POST /api/mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: %zu\r\n\r\n%s",strlen(line),line);
        size_t used = 0;
        ssize_t n;
        while ((n=read(fd,answer+used,sizeof(answer)-1-used))>0) used+=n;
        close(fd);
        answer[used]=0;
        if (!strstr(answer,"200 OK") || !strstr(answer,"\"result\"") || strstr(answer,"\"isError\":true")) {
            puts("{\"type\":\"result\",\"subtype\":\"failure\",\"result\":\"Tool request failed\"}");
            return 1;
        }
        puts("{\"type\":\"stream_event\",\"event\":{\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}}");
        fflush(stdout);
    }
    puts("{\"type\":\"result\",\"subtype\":\"success\"}");
    return 0;
}
