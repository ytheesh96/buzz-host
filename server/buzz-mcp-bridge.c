// buzz-mcp-bridge: the agent's Buzz tools, forwarded in a few hundred KB of C.
//
//   buzz-mcp-bridge <agent-pubkey> [--attention] [--computer] [--orchestrate]
//
// One per agent session (started by the wrapper buzz-host writes): it forwards
// stdio MCP JSON-RPC to buzz-host's single MCP session server on
// $XDG_RUNTIME_DIR/buzz-host/mcp.sock, opening with the _buzzMcpInit line that
// names the agent, its tool groups, chat key and cwd. buzz-host owns memory,
// Attention and orchestrator state, so a session is a few hundred KB here
// instead of a whole Node/V8 process. stdin EOF exits 0; if buzz-host restarts
// the bridge reconnects and re-sends the handshake before replaying what it had
// not written yet, so a session keeps its tools across a host restart.
// Requests that buzz-host had already received when it went away get a JSON-RPC
// error for their id (see drop_socket), so the agent's tool call fails fast
// instead of hanging until the runtime's own timeout.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#define MAX_PENDING ((size_t)4 << 20) /* buffered stdin, one MCP line cap */
#define CHUNK 65536
#define RECONNECT_MS 250
#define STARTUP_TRIES 20
#define MAX_INFLIGHT 1024           /* request ids awaiting an answer; oldest evicted */
#define MAX_ID_LEN 256              /* longer ids are forwarded but not tracked */
#define MAX_LINE ((size_t)64 << 20) /* socket line held back to read its id */
#define LOST_MESSAGE "buzz-host restarted; the call was interrupted, retry it"
#define USAGE \
  "buzz-mcp-bridge: usage: buzz-mcp-bridge <agent-pubkey> [--attention] [--computer] [--orchestrate]\n"
typedef struct {
  char *data;
  size_t off, len, cap;
} buffer;
/* stdin -> socket. [off, len) is unsent. [line_start, off) is the sent head of
 * the line being written: buzz-host has not seen that line whole, so it is kept
 * to be replayed if the socket dies. [0, init_end) is the bridge's handshake. */
static buffer pending;
static size_t line_start, init_end;
static int line_lost; /* the current line's head outgrew MAX_PENDING and was let go */
static int skip_line; /* drop stdin up to the next newline (the rest of a lost line) */
/* socket -> stdout. Only whole lines [off, out_ready) go to stdout; a partial
 * line [out_ready, len) waits for its newline so its id can be read, unless it
 * outgrew MAX_LINE (passthru: streamed as is until its newline). */
static buffer out;
static size_t out_ready;
static int passthru;
static int sock = -1;
static const char *init_line;
static size_t init_len;
/* Raw JSON text of the ids of requests buzz-host has received whole and not
 * answered yet, oldest first. */
static char *inflight[MAX_INFLIGHT];
static size_t inflight_len[MAX_INFLIGHT];
static size_t n_inflight;
static void die(const char *what) {
  fprintf(stderr, "buzz-mcp-bridge: %s\n", what);
  exit(1);
}
static size_t avail(const buffer *b) { return b->len - b->off; }
static void reset(buffer *b) { b->off = b->len = 0; }
static int push(buffer *b, const void *data, size_t n) {
  if (!n) return 0;
  if (b->len + n > b->cap) {
    size_t cap = b->cap ? b->cap : 4096;
    while (cap < b->len + n) cap *= 2;
    char *p = realloc(b->data, cap);
    if (!p) return -1;
    b->data = p;
    b->cap = cap;
  }
  memcpy(b->data + b->len, data, n);
  b->len += n;
  return 0;
}
static int push_str(buffer *b, const char *s) { return push(b, s, strlen(s)); }
/* Write b[off, end) to fd. 1 = all sent, 0 = would block, -1 = fatal. */
static int write_some(buffer *b, int fd, size_t end) {
  while (b->off < end) {
    ssize_t n = write(fd, b->data + b->off, end - b->off);
    if (n > 0) b->off += (size_t)n;
    else if (n < 0 && errno == EINTR) continue;
    else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
    else return -1;
  }
  return 1;
}
/* Drop b[0, keep) (keep <= off) and move the rest down. */
static void shift(buffer *b, size_t keep) {
  if (!keep) return;
  memmove(b->data, b->data + keep, b->len - keep);
  b->len -= keep;
  b->off -= keep;
}
/* JSON string literal: quotes, backslashes and control characters escaped. */
static int json_string(buffer *b, const char *s) {
  static const char *hex = "0123456789abcdef";
  static const char named[] = "\"\\\n\r\t\b\f";
  static const char *escaped[] = {"\\\"", "\\\\", "\\n", "\\r", "\\t", "\\b", "\\f"};
  char esc[7] = "\\u0000";
  if (push_str(b, "\"")) return -1;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    const char *hit = *p >= 0x20 ? strchr(named, (int)*p) : NULL;
    if (hit) {
      if (push_str(b, escaped[hit - named])) return -1;
    } else if (*p >= 0x20) {
      if (push(b, p, 1)) return -1;
    } else {
      esc[4] = hex[*p >> 4];
      esc[5] = hex[*p & 0xf];
      if (push(b, esc, 6)) return -1;
    }
  }
  return push_str(b, "\"");
}
static int is_hex64(const char *s) {
  size_t i;
  if (!s || strlen(s) != 64) return 0;
  for (i = 0; i < 64; i++)
    if (!strchr("0123456789abcdef", s[i]) || s[i] == '\0') return 0;
  return 1;
}
static int connect_once(const struct sockaddr_un *addr) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (connect(fd, (const struct sockaddr *)addr, sizeof *addr) != 0) {
    close(fd);
    return -1;
  }
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  return fd;
}
/* A minimal JSON scanner: enough to find a message's top-level "id" and
 * "method". Each skip_* returns the index just past what it skipped, 0 if the
 * text is malformed (a line always starts with '{', so 0 is never valid). */
static size_t skip_ws(const char *s, size_t i, size_t n) {
  while (i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
  return i;
}
static size_t skip_string(const char *s, size_t i, size_t n) {
  for (i++; i < n; i++) {
    if (s[i] == '\\') i++;
    else if (s[i] == '"') return i + 1;
  }
  return 0;
}
static size_t skip_value(const char *s, size_t i, size_t n) {
  if (i >= n) return 0;
  if (s[i] == '"') return skip_string(s, i, n);
  if (s[i] == '{' || s[i] == '[') {
    int depth = 0;
    while (i < n) {
      if (s[i] == '"') {
        if (!(i = skip_string(s, i, n))) return 0;
        continue;
      }
      if (s[i] == '{' || s[i] == '[') depth++;
      else if ((s[i] == '}' || s[i] == ']') && --depth == 0) return i + 1;
      i++;
    }
    return 0;
  }
  size_t start = i;
  while (i < n && s[i] && !strchr(",}] \t\r\n", s[i])) i++;
  return i > start ? i : 0;
}
/* 1 if line is a JSON object; *id = its top-level id (a string or number, raw
 * text) or NULL, *method = whether it has a top-level "method". */
static int scan_message(const char *s, size_t n, const char **id, size_t *id_len, int *method) {
  *id = NULL;
  *id_len = 0;
  *method = 0;
  size_t i = skip_ws(s, 0, n), e;
  if (i >= n || s[i] != '{') return 0;
  i = skip_ws(s, i + 1, n);
  if (i < n && s[i] == '}') return 1;
  for (;;) {
    if (i >= n || s[i] != '"' || !(e = skip_string(s, i, n))) return 0;
    const char *key = s + i + 1;
    size_t key_len = e - i - 2;
    i = skip_ws(s, e, n);
    if (i >= n || s[i] != ':') return 0;
    i = skip_ws(s, i + 1, n);
    if (!(e = skip_value(s, i, n))) return 0;
    if (key_len == 2 && !memcmp(key, "id", 2)) {
      int ok = s[i] == '"' || s[i] == '-' || (s[i] >= '0' && s[i] <= '9');
      *id = ok ? s + i : NULL; // null/bool/object ids are not answerable
      *id_len = ok ? e - i : 0;
    } else if (key_len == 6 && !memcmp(key, "method", 6)) {
      *method = 1;
    }
    i = skip_ws(s, e, n);
    if (i < n && s[i] == ',') i = skip_ws(s, i + 1, n);
    else return i < n && s[i] == '}';
  }
}
static void forget(size_t k) {
  free(inflight[k]);
  memmove(inflight + k, inflight + k + 1, (n_inflight - k - 1) * sizeof *inflight);
  memmove(inflight_len + k, inflight_len + k + 1, (n_inflight - k - 1) * sizeof *inflight_len);
  n_inflight--;
}
/* A whole request line reached buzz-host: remember its id until it is answered. */
static void request_sent(const char *line, size_t n) {
  const char *id;
  size_t id_len;
  int method;
  if (!scan_message(line, n, &id, &id_len, &method) || !id || !method || id_len > MAX_ID_LEN) return;
  char *copy = malloc(id_len);
  if (!copy) die("out of memory");
  memcpy(copy, id, id_len);
  if (n_inflight == MAX_INFLIGHT) forget(0); // never answered: let the oldest go untracked
  inflight[n_inflight] = copy;
  inflight_len[n_inflight++] = id_len;
}
/* A whole line came back from buzz-host: a response settles its request. */
static void response_seen(const char *line, size_t n) {
  const char *id;
  size_t id_len;
  int method;
  if (!scan_message(line, n, &id, &id_len, &method) || !id || method) return;
  for (size_t k = 0; k < n_inflight; k++)
    if (inflight_len[k] == id_len && !memcmp(inflight[k], id, id_len)) {
      forget(k);
      return;
    }
}
/* Answer a lost request on stdout (whole lines only: see drop_socket). */
static void fail_id(const char *id, size_t id_len) {
  if (push_str(&out, "{\"jsonrpc\":\"2.0\",\"id\":") || push(&out, id, id_len) ||
      push_str(&out, ",\"error\":{\"code\":-32000,\"message\":\"" LOST_MESSAGE "\"}}\n"))
    die("out of memory");
  out_ready = out.len;
}
/* A request line that will never be sent: answer it now. */
static void fail_request(const char *line, size_t n) {
  const char *id;
  size_t id_len;
  int method;
  if (scan_message(line, n, &id, &id_len, &method) && id && method) fail_id(id, id_len);
}
/* pending[off - sent, off) was just written: note each request line it completed. */
static void lines_sent(size_t sent) {
  for (size_t i = pending.off - sent; i < pending.off; i++) {
    if (pending.data[i] != '\n') continue;
    if (i >= init_end && !line_lost) request_sent(pending.data + line_start, i - line_start);
    line_lost = 0;
    line_start = i + 1;
  }
}
/* Send what the socket takes, then keep only the current line's sent head and
 * the unsent bytes. 1 = all sent, 0 = would block, -1 = fatal. */
static int flush_pending(void) {
  size_t before = pending.off;
  int r = write_some(&pending, sock, pending.len);
  lines_sent(pending.off - before);
  if (!line_lost && pending.off - line_start > MAX_PENDING) line_lost = 1;
  size_t keep = line_lost ? pending.off : line_start;
  shift(&pending, keep);
  line_start = line_lost ? pending.off : line_start - keep;
  init_end = init_end > keep ? init_end - keep : 0;
  return r;
}
/* New bytes from buzz-host: release whole lines to stdout, noting responses. */
static void from_socket(const char *chunk, size_t n) {
  if (push(&out, chunk, n)) die("out of memory");
  for (size_t i = out.len - n; i < out.len; i++) {
    if (out.data[i] != '\n') continue;
    if (!passthru) response_seen(out.data + out_ready, i - out_ready);
    passthru = 0;
    out_ready = i + 1;
  }
  if (passthru || out.len - out_ready > MAX_LINE) {
    passthru = 1;
    out_ready = out.len;
  }
}
/* Write whole lines to stdout. -1 = the runtime closed it. */
static int flush_out(void) {
  int r = write_some(&out, 1, out_ready);
  if (r < 0) return -1;
  if (out.off == out_ready) {
    out_ready -= out.off;
    shift(&out, out.off);
    if (!out.len && out.cap > ((size_t)1 << 20)) { // give back a big line's buffer
      free(out.data);
      out = (buffer){0};
    }
  }
  return 0;
}
/* The socket died. Responses it still holds are read first. Request lines it
 * took whole are lost with it: each id still unanswered gets an error now. The
 * line being written never arrived whole, so it is replayed with the bytes never
 * written; the handshake is not (queue_init sends a fresh one). */
static void drop_socket(void) {
  if (sock >= 0) {
    char chunk[CHUNK];
    ssize_t got;
    while ((got = read(sock, chunk, sizeof chunk)) > 0 || (got < 0 && errno == EINTR))
      if (got > 0) from_socket(chunk, (size_t)got);
    close(sock);
  }
  sock = -1;

  size_t from = pending.off < init_end ? init_end : line_start;
  if (line_lost) {
    char *nl = memchr(pending.data + pending.off, '\n', pending.len - pending.off);
    from = nl ? (size_t)(nl - pending.data) + 1 : pending.len;
    skip_line = !nl;
  }
  pending.off = from;
  shift(&pending, from);
  line_start = init_end = 0;
  line_lost = 0;

  if (passthru) {
    if (push_str(&out, "\n")) die("out of memory"); // end the cut-off line
  } else {
    out.len = out_ready; // a partial line from the dead socket never completes
  }
  passthru = 0;
  out_ready = out.len;
  for (size_t k = 0; k < n_inflight; k++) {
    fail_id(inflight[k], inflight_len[k]);
    free(inflight[k]);
  }
  n_inflight = 0;
}
static void queue_init(void) {
  size_t live = avail(&pending);
  if (init_len + live > MAX_PENDING) { // too much unsent traffic: the handshake wins
    const char *p = pending.data + pending.off, *end = p + live, *nl;
    for (; (nl = memchr(p, '\n', (size_t)(end - p))); p = nl + 1) fail_request(p, (size_t)(nl - p));
    skip_line = p < end; // the rest of a cut-off line is still to come on stdin
    reset(&pending);
    live = 0;
  }
  char *p = malloc(init_len + live);
  if (!p) die("out of memory");
  memcpy(p, init_line, init_len);
  if (live) memcpy(p + init_len, pending.data + pending.off, live);
  free(pending.data);
  pending.data = p;
  pending.off = 0;
  pending.len = pending.cap = init_len + live;
  line_start = 0;
  line_lost = 0;
  init_end = init_len;
}
int main(int argc, char **argv) {
  const char *pubkey = NULL;
  int attention = 0, computer = 0, orchestrate = 0, i;
  for (i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--attention")) attention = 1;
    else if (!strcmp(argv[i], "--computer")) computer = 1;
    else if (!strcmp(argv[i], "--orchestrate")) orchestrate = 1;
    else if (argv[i][0] == '-' || pubkey) {
      fputs(USAGE, stderr);
      return 2;
    } else pubkey = argv[i];
  }
  if (!pubkey) pubkey = getenv("BUZZHOST_AGENT");
  if (!is_hex64(pubkey)) {
    fputs(USAGE, stderr);
    return 2;
  }
  // Worker Solo chats set BUZZHOST_NO_ORCHESTRATE=1 via the runner so even an
  // orchestrator delegating to itself has zero orch_* tools (MAX_DEPTH = 1).
  const char *no_orch = getenv("BUZZHOST_NO_ORCHESTRATE");
  if (orchestrate && no_orch && !strcmp(no_orch, "1")) orchestrate = 0;
  signal(SIGPIPE, SIG_IGN);
  char cwd[4096];
  if (!getcwd(cwd, sizeof cwd)) snprintf(cwd, sizeof cwd, ".");
  const char *chat = getenv("BUZZHOST_CHAT");
  const char *runs_on = getenv("BUZZHOST_RUNTIME");
  const char *runtime = getenv("XDG_RUNTIME_DIR");
  char fallback[64];
  if (!runtime || !*runtime) {
    snprintf(fallback, sizeof fallback, "/run/user/%u", (unsigned)geteuid());
    runtime = fallback;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  int n = snprintf(addr.sun_path, sizeof addr.sun_path, "%s/buzz-host/mcp.sock", runtime);
  if (n < 0 || (size_t)n >= sizeof addr.sun_path) die("socket path is too long");
  buffer init = {0};
  char flags[96];
  snprintf(flags, sizeof flags, "\",\"attention\":%s,\"computer\":%s,\"orchestrate\":%s",
           attention ? "true" : "false", computer ? "true" : "false", orchestrate ? "true" : "false");
  if (push_str(&init, "{\"_buzzMcpInit\":true,\"pubkey\":\"") || push(&init, pubkey, 64) ||
      push_str(&init, flags) || push_str(&init, ",\"chat\":") || json_string(&init, chat ? chat : "") ||
      push_str(&init, ",\"runtime\":") || json_string(&init, runs_on ? runs_on : "") ||
      push_str(&init, ",\"cwd\":") || json_string(&init, cwd) || push_str(&init, "}\n"))
    die("out of memory");
  init_line = init.data;
  init_len = init.len;
  for (i = 0; i < STARTUP_TRIES && sock < 0; i++) {
    sock = connect_once(&addr);
    if (sock < 0) {
      struct timespec ts = {0, 50 * 1000000L};
      nanosleep(&ts, NULL);
    }
  }
  if (sock < 0) die("buzz-host is not running on this host (no mcp.sock)");
  queue_init();
  if (flush_pending() < 0) drop_socket();
  for (;;) {
    // buzz-host restarted: keep trying so the next request lands on the new one.
    if (sock < 0 && (sock = connect_once(&addr)) >= 0) {
      queue_init();
      if (flush_pending() < 0) drop_socket();
    }
    struct pollfd fds[3];
    nfds_t nfds = 0;
    int in = -1, sk = -1, op = -1;
    if (avail(&pending) < MAX_PENDING) {
      in = (int)nfds;
      fds[nfds++] = (struct pollfd){.fd = 0, .events = POLLIN};
    }
    if (sock >= 0) {
      sk = (int)nfds;
      fds[nfds++] = (struct pollfd){
        .fd = sock,
        .events = (short)((out_ready > out.off ? 0 : POLLIN) | (avail(&pending) ? POLLOUT : 0)),
      };
    }
    if (out_ready > out.off) {
      op = (int)nfds;
      fds[nfds++] = (struct pollfd){.fd = 1, .events = POLLOUT};
    }
    int r = poll(fds, nfds, sock >= 0 ? -1 : RECONNECT_MS);
    if (r < 0) {
      if (errno == EINTR) continue;
      die("poll failed");
    }
    if (op >= 0 && fds[op].revents && flush_out() < 0) return 0; // runtime closed stdout
    if (sk >= 0) {
      short rev = fds[sk].revents;
      if ((rev & POLLOUT) && flush_pending() < 0) drop_socket();
      if (sock >= 0 && (rev & POLLIN)) {
        char chunk[CHUNK];
        ssize_t got = read(sock, chunk, sizeof chunk);
        if (got > 0) {
          from_socket(chunk, (size_t)got);
          if (flush_out() < 0) return 0;
        } else if (got == 0) {
          drop_socket(); // buzz-host stopped; reconnect before the next line
        } else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
          drop_socket();
        }
      }
      if (sock >= 0 && (rev & (POLLERR | POLLHUP | POLLNVAL))) drop_socket();
    }
    if (in >= 0 && fds[in].revents) {
      char chunk[CHUNK];
      ssize_t got = read(0, chunk, sizeof chunk);
      if (got == 0) return 0; // stdin EOF: this session is over
      if (got > 0) {
        size_t skip = 0;
        if (skip_line) { // the rest of a line whose head was lost with the socket
          char *nl = memchr(chunk, '\n', (size_t)got);
          skip = nl ? (size_t)(nl - chunk) + 1 : (size_t)got;
          skip_line = !nl;
        }
        if (push(&pending, chunk + skip, (size_t)got - skip)) die("out of memory");
        if (sock >= 0 && flush_pending() < 0) drop_socket();
      } else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
        return 0;
      }
    }
  }
}
