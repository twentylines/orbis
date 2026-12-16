// Two disjoint modes. Only the wake process can request resume. The console
// reads one immutable document at startup and has no access to any API.
#include <event2/buffer.h>
#include <event2/event.h>
#include <event2/http.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *page, *policy, *key;
static bool starting, console;
static char document[1024 * 1024 + 1];

static bool load_console(void) {
    FILE *file = fopen("/sentinel.html", "rb");
    if (!file) return false;
    size_t size = fread(document, 1, sizeof document, file);
    bool valid = feof(file) && !ferror(file) && size && size < sizeof document &&
                 !memchr(document, 0, size);
    fclose(file);
    page = document;
    return valid;
}

static void request(struct evhttp_request *req, void *base) {
    struct evkeyvalq *out = evhttp_request_get_output_headers(req);
    evhttp_add_header(out, "Cache-Control", "no-store");
    if (console) evhttp_add_header(out, "X-Orbis-Console", "sentinel");
    else evhttp_add_header(out, "X-Orbis-Suspended", "1");
    evhttp_add_header(out, "Referrer-Policy", "no-referrer");
    evhttp_add_header(out, "X-Content-Type-Options", "nosniff");
    const char *path = evhttp_request_get_uri(req);
    enum evhttp_cmd_type method = evhttp_request_get_command(req);
    if (console) path = evhttp_uri_get_path(evhttp_request_get_evhttp_uri(req));
    if (console && (!path || (method != EVHTTP_REQ_GET && method != EVHTTP_REQ_HEAD) ||
                    (strcmp(path, "/recovery/") && strcmp(path, "/recovery")))) {
        evhttp_send_reply(req, 404, "Not Found", NULL);
        return;
    }
    if (method == EVHTTP_REQ_POST && !strcmp(path, "/_orbis/wake")) {
        struct evkeyvalq *in = evhttp_request_get_input_headers(req);
        const char *site = evhttp_find_header(in, "Sec-Fetch-Site");
        const char *token = evhttp_find_header(in, "X-Orbis-Wake");
        if (starting || !token || strcmp(token, key) || (site && strcmp(site, "same-origin"))) {
            evhttp_send_reply(req, 403, "Forbidden", NULL);
            return;
        }
        starting = true;
        evhttp_send_reply(req, 202, "Accepted", NULL);
        // Give the proxy time to flush the receipt before ending the container.
        const struct timeval delay = {0, 300000};
        event_base_loopexit(base, &delay);
        return;
    }
    if ((method != EVHTTP_REQ_GET && method != EVHTTP_REQ_HEAD) || !strncmp(path, "/api/", 5)) {
        evhttp_send_reply(req, 503, "Service Unavailable", NULL);
        return;
    }
    evhttp_add_header(out, "Content-Security-Policy", policy);
    evhttp_add_header(out, "Content-Type", "text/html; charset=utf-8");
    struct evbuffer *body = evhttp_request_get_output_buffer(req);
    evbuffer_add_reference(body, page, strlen(page), NULL, NULL);
    evhttp_send_reply(req, 200, "OK", body);
}

int main(void) {
    page = getenv("ORBIS_PAGE");
    policy = getenv("ORBIS_POLICY");
    key = getenv("ORBIS_KEY");
    if (!policy || !*policy) return 1;
    console = getenv("ORBIS_CONSOLE") != NULL;
    if (console) {
        if (key || page || !load_console()) return 1;
    } else if (!page || !*page || !key || strlen(key) != 64) return 1;
    signal(SIGPIPE, SIG_IGN);
    struct event_base *base = event_base_new();
    if (!base) return 1;
    struct evhttp *http = evhttp_new(base);
    if (!http) return 1;
    evhttp_set_timeout(http, 8);
    evhttp_set_max_headers_size(http, 32768);
    evhttp_set_max_body_size(http, 65536);
    evhttp_set_allowed_methods(http, EVHTTP_REQ_GET | EVHTTP_REQ_HEAD | EVHTTP_REQ_POST |
        EVHTTP_REQ_PUT | EVHTTP_REQ_DELETE | EVHTTP_REQ_PATCH | EVHTTP_REQ_OPTIONS);
    evhttp_set_gencb(http, request, base);
    if (evhttp_bind_socket(http, "0.0.0.0", 3000)) return 1;
    return event_base_dispatch(base) != 0 || !starting;
}
