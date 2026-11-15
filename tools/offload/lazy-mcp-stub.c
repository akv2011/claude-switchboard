#define _GNU_SOURCE
/* lazy-mcp-stub <name> -- <command> [args...]
 *
 * The warm path of lazy-mcp (same folder) in C. Every Claude chat starts every configured MCP server, and
 * each lazy-mcp wrapper is a Node process: 12-14 MB each, which came to 6 GB for 432 wrappers on one machine,
 * most never used. This answers the handshake from the saved copy in
 * ~/.cache/lazy-mcp/<name>.json (mapped read-only, so it costs no private memory) and stays under 1 MB.
 * At the first request that needs the real server it execs `node lazy-mcp <name> -- <command>` with
 * LAZY_MCP_RESUME_FD=<n>, an open and already unlinked temp file holding the client's initialize line and then
 * every byte read but not handled, so nothing stays on disk if node fails.
 * With no saved copy, or with LAZY_MCP_LOG set, it execs lazy-mcp at once, which does everything itself.
 *
 * It must answer byte for byte what lazy-mcp answers; test_lazy_mcp_stub.mjs compares the two.
 * Build: cc -O2 -o ~/.local/bin/lazy-mcp-stub lazy-mcp-stub.c
 */
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *skip_ws(const char *p, const char *e) { while (p < e && isspace((unsigned char)*p)) p++; return p; }

/* The end of the JSON string that starts at p (p points at its opening quote), or NULL. */
static const char *skip_string(const char *p, const char *e) {
  for (p++; p < e; p++) {
    if (*p == '\\') p++;
    else if (*p == '"') return p + 1;
  }
  return NULL;
}

/* The end of the JSON value that starts at p, or NULL when it is cut short. */
static const char *skip_value(const char *p, const char *e) {
  if (p >= e) return NULL;
  if (*p == '"') return skip_string(p, e);
  if (*p == '{' || *p == '[') {
    int depth = 0;
    while (p < e) {
      if (*p == '"') { p = skip_string(p, e); if (!p) return NULL; continue; }
      if (*p == '{' || *p == '[') depth++;
      else if ((*p == '}' || *p == ']') && --depth == 0) return p + 1;
      p++;
    }
    return NULL;
  }
  while (p < e && *p != ',' && *p != '}' && *p != ']' && !isspace((unsigned char)*p)) p++;
  return p;
}

/* The raw value of `key` among the top-level keys of the object in [s, e). 1 when found. */
static int find_key(const char *s, const char *e, const char *key, const char **vs, const char **ve) {
  size_t klen = strlen(key);
  const char *p = skip_ws(s, e);
  if (p >= e || *p != '{') return 0;
  p++;
  for (;;) {
    p = skip_ws(p, e);
    if (p < e && *p == ',') { p++; continue; }
    if (p >= e || *p != '"') return 0;
    const char *kend = skip_string(p, e);
    if (!kend) return 0;
    int match = (size_t)(kend - p - 2) == klen && !memcmp(p + 1, key, klen);
    p = skip_ws(kend, e);
    if (p >= e || *p != ':') return 0;
    p = skip_ws(p + 1, e);
    const char *end = skip_value(p, e);
    if (!end) return 0;
    if (match) { *vs = p; *ve = end; return 1; }
    p = end;
  }
}

static void put(const char *p, size_t n) {
  while (n) {
    ssize_t w = write(1, p, n);
    if (w < 0) { if (errno == EINTR) continue; _exit(0); } /* the chat is gone */
    p += w; n -= (size_t)w;
  }
}
#define LIT(s) put(s, sizeof(s) - 1)

static void answer(const char *id, size_t idlen, const char *res, size_t reslen) {
  LIT("{\"jsonrpc\":\"2.0\",\"id\":"); put(id, idlen); LIT(",\"result\":"); put(res, reslen); LIT("}\n");
}

static char **node_argv; /* node, script, name, --, command... , NULL */

static void run_lazy_mcp(void) {
  const char *node = getenv("LAZY_MCP_NODE");
  if (node) execv(node, node_argv);
  execv("/opt/homebrew/bin/node", node_argv);
  execv("/usr/local/bin/node", node_argv);
  execv("/usr/bin/node", node_argv);
  execvp("node", node_argv);
  fprintf(stderr, "lazy-mcp-stub: cannot run node: %s\n", strerror(errno));
  _exit(1);
}

int main(int argc, char **argv) {
  if (argc < 4 || strcmp(argv[2], "--")) { fprintf(stderr, "usage: lazy-mcp-stub <name> -- <command> [args...]\n"); return 2; }
  const char *home = getenv("HOME") ? getenv("HOME") : "";
  const char *script = getenv("LAZY_MCP_SCRIPT");
  char scriptbuf[4096], cachepath[4096], safe[256];
  if (!script) { snprintf(scriptbuf, sizeof scriptbuf, "%s/.local/bin/lazy-mcp", home); script = scriptbuf; }
  node_argv = calloc((size_t)argc + 2, sizeof *node_argv);
  node_argv[0] = "node"; node_argv[1] = (char *)script;
  for (int i = 1; i < argc; i++) node_argv[i + 1] = argv[i];

  /* The cache file name, as lazy-mcp spells it: every character but [A-Za-z0-9_.-] becomes "_". */
  size_t n = 0;
  for (const char *c = argv[1]; *c && n < sizeof safe - 1; c++) safe[n++] = (isalnum((unsigned char)*c) || strchr("_.-", *c)) ? *c : '_';
  safe[n] = 0;
  snprintf(cachepath, sizeof cachepath, "%s/.cache/lazy-mcp/%s.json", home, safe);

  const char *init = NULL, *init_e = NULL, *tools = NULL, *tools_e = NULL, *lists = NULL, *lists_e = NULL;
  int fd = open(cachepath, O_RDONLY);
  struct stat st;
  if (fd < 0 || getenv("LAZY_MCP_LOG") || fstat(fd, &st) || st.st_size == 0) run_lazy_mcp();
  const char *cache = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (cache == MAP_FAILED) run_lazy_mcp();
  close(fd);
  const char *cache_e = cache + st.st_size;
  if (!find_key(cache, cache_e, "initialize", &init, &init_e) || !find_key(cache, cache_e, "tools", &tools, &tools_e) ||
      *init != '{' || *tools != '{') run_lazy_mcp(); /* what lazy-mcp calls cold */
  if (!find_key(cache, cache_e, "lists", &lists, &lists_e)) lists = lists_e = NULL;

  size_t cap = 1 << 16, len = 0, done = 0; /* buf[done..len) is read but not handled */
  char *buf = malloc(cap), *initline = NULL;
  size_t initlen = 0;
  for (;;) {
    char *nl = memchr(buf + done, '\n', len - done);
    if (!nl) {
      if (done) { memmove(buf, buf + done, len - done); len -= done; done = 0; }
      if (len == cap) buf = realloc(buf, cap *= 2);
      ssize_t r = read(0, buf + len, cap - len);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) return 0; /* the chat closed before it needed the real server */
      len += (size_t)r;
      continue;
    }
    const char *line = buf + done, *line_e = nl, *m, *m_e, *id = NULL, *id_e = NULL;
    size_t next = (size_t)(nl - buf) + 1;
    int has_method = find_key(line, line_e, "method", &m, &m_e) && *m == '"';
    int has_id = find_key(line, line_e, "id", &id, &id_e);
    if (!has_method) { done = next; continue; } /* not JSON, or the client answering a server that is not running */
    size_t mlen = (size_t)(m_e - m) - 2;
    m++;
#define IS(name) (mlen == sizeof(name) - 1 && !memcmp(m, name, mlen))
    if (IS("initialize")) {
      free(initline);
      initlen = (size_t)(line_e - line);
      initline = malloc(initlen + 1);
      memcpy(initline, line, initlen);
      if (has_id) answer(id, (size_t)(id_e - id), init, (size_t)(init_e - init));
    } else if (IS("notifications/initialized")) {
      /* the real server gets its own when it starts */
    } else if (IS("tools/list") && !memmem(line, (size_t)(line_e - line), "\"cursor\"", 8)) {
      if (has_id) answer(id, (size_t)(id_e - id), tools, (size_t)(tools_e - tools)); /* a request with a cursor wants a page: the real server */
    } else if (IS("ping")) {
      if (has_id) answer(id, (size_t)(id_e - id), "{}", 2);
    } else {
      /* A saved whole list (prompts/list ...): only for a request with no cursor anywhere in it. */
      char key[64];
      const char *l, *l_e;
      int saved = 0;
      if (lists && mlen < sizeof key && !memmem(line, (size_t)(line_e - line), "\"cursor\"", 8)) {
        memcpy(key, m, mlen); key[mlen] = 0;
        saved = strstr(key, "/list") != NULL && find_key(lists, lists_e, key, &l, &l_e);
      }
      if (saved) {
        if (has_id) answer(id, (size_t)(id_e - id), l, (size_t)(l_e - l));
      } else if (!initline) {
        /* A newer client's probe before initialize: answer as the legacy server the saved copy describes. */
        if (has_id) { LIT("{\"jsonrpc\":\"2.0\",\"id\":"); put(id, (size_t)(id_e - id)); LIT(",\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n"); }
      } else if (!has_id) {
        /* a notification changes nothing in a server that is not running */
      } else {
        /* The real server is needed: hand over the initialize line and everything not handled yet. */
        char tmpl[4096], fdbuf[16];
        const char *dirs[] = { getenv("TMPDIR"), "/tmp", "/var/tmp" };
        int t = -1;
        for (size_t i = 0; t < 0 && i < 3; i++) {
          if (!dirs[i] || !*dirs[i]) continue;
          snprintf(tmpl, sizeof tmpl, "%s/lazy-mcp-resume-XXXXXX", dirs[i]);
          t = mkstemp(tmpl);
        }
        if (t < 0) { fprintf(stderr, "lazy-mcp-stub: no temp file: %s\n", strerror(errno)); return 1; }
        unlink(tmpl); /* lazy-mcp reads it through the inherited descriptor */
        size_t rest = len - done;
        if (write(t, initline, initlen) != (ssize_t)initlen || write(t, "\n", 1) != 1 || write(t, buf + done, rest) != (ssize_t)rest ||
            lseek(t, 0, SEEK_SET) != 0) {
          fprintf(stderr, "lazy-mcp-stub: handover: %s\n", strerror(errno)); return 1;
        }
        snprintf(fdbuf, sizeof fdbuf, "%d", t);
        setenv("LAZY_MCP_RESUME_FD", fdbuf, 1);
        run_lazy_mcp();
      }
    }
    done = next;
  }
}
