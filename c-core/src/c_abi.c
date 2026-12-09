#ifndef SHANGBO_BUILD_SHARED
#define SHANGBO_BUILD_SHARED
#endif
#include "c_abi.h"
#include "safety.h"
#include "command_guard.h"
#include "injection_detector.h"
#include "loop_guard.h"

#include <stdio.h>
#include <string.h>

static void copy_str_safe(char *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    snprintf(dst, cap, "%s", src);
}

SHANGBO_API int shangbo_abi_version(void) {
    return 1;
}

SHANGBO_API void shangbo_set_user_data_dir(const char *dir) {
    safety_set_user_data_dir(dir);
}

SHANGBO_API int shangbo_audit_hard_lines(
    const char *command,
    char *reason_buf,
    size_t reason_cap,
    char *cat_buf,
    size_t cat_cap
) {
    SafetyVerdict v = audit_hard_lines(command ? command : "");
    copy_str_safe(reason_buf, reason_cap, v.reason);
    copy_str_safe(cat_buf, cat_cap, safety_category_to_string(v.category));
    return (int)v.tier;
}

SHANGBO_API int shangbo_classify_tool(
    const char *tool,
    const char *path,
    const char *command,
    int autonomy_code,
    const char *workspace,
    char *reason_buf,
    size_t reason_cap,
    char *cat_buf,
    size_t cat_cap,
    int *out_auto_approvable
) {
    SafetyContext ctx;
    memset(&ctx, 0, sizeof(ctx));
    copy_str_safe(ctx.working_directory, sizeof(ctx.working_directory), (workspace && *workspace) ? workspace : ".");
    if (autonomy_code == 0) ctx.autonomy = AUTONOMY_STRICT;
    else if (autonomy_code == 2) ctx.autonomy = AUTONOMY_TRUSTED;
    else ctx.autonomy = AUTONOMY_BALANCED;

    SafetyVerdict v = audit_tool_call(
        tool ? tool : "",
        (path && *path) ? path : NULL,
        (command && *command) ? command : NULL,
        &ctx
    );
    copy_str_safe(reason_buf, reason_cap, v.reason);
    copy_str_safe(cat_buf, cat_cap, safety_category_to_string(v.category));
    if (out_auto_approvable) *out_auto_approvable = v.auto_approvable ? 1 : 0;
    return (int)v.tier;
}

SHANGBO_API int shangbo_is_command_safe(const char *command, const char *workspace) {
    return is_command_safe_for_auto_approval(command ? command : "", (workspace && *workspace) ? workspace : ".") ? 1 : 0;
}

SHANGBO_API int shangbo_scan_injection(
    const char *text,
    char *reason_buf,
    size_t reason_cap
) {
    InjectionFinding f = scan_injection_rules(text ? text : "");
    copy_str_safe(reason_buf, reason_cap, f.reason);
    return (int)f.level;
}

static int is_polling_sig_fast(const char *sig) {
    if (!sig) return 0;
    const char *colon = strchr(sig, ':');
    size_t nlen = colon ? (size_t)(colon - sig) : strlen(sig);
    while (nlen > 0 && (sig[nlen - 1] == ' ' || sig[nlen - 1] == '\t')) --nlen;
    const char *suffix = "generation_result";
    size_t slen = 17;
    if (nlen < slen) return 0;
    const char *tail = sig + (nlen - slen);
    for (size_t i = 0; i < slen; ++i) {
        unsigned char a = (unsigned char)tail[i];
        unsigned char b = (unsigned char)suffix[i];
        if (a >= 'A' && a <= 'Z') a = (unsigned char)(a - 'A' + 'a');
        if (a != b) return 0;
    }
    if (nlen == slen) return 1;
    if (tail[-1] == ':') return 1;
    if (nlen >= slen + 2 && tail[-1] == '_' && tail[-2] == '_') return 1;
    return 0;
}

SHANGBO_API int shangbo_detect_stuck(
    const char **sigs,
    const int *is_errors,
    int count,
    int limit,
    char *reason_buf,
    size_t reason_cap
) {
    if (!sigs || !is_errors || count <= 0 || limit <= 0 || count < limit) {
        if (reason_buf && reason_cap > 0) reason_buf[0] = '\0';
        return 0;
    }
    int start = count - limit;
    int all_err = 1;
    for (int i = start; i < count; ++i) {
        if (!is_errors[i]) { all_err = 0; break; }
    }
    if (all_err) {
        const char *last = sigs[count - 1] ? sigs[count - 1] : "";
        if (reason_buf && reason_cap > 0) {
            snprintf(reason_buf, reason_cap,
                     "工具已连续失败 %d 次（%s），先停下来请人看一眼，不要继续烧 Token。",
                     limit, last);
        }
        return 1;
    }
    const char *first = sigs[start] ? sigs[start] : "";
    int all_same = 1;
    for (int i = start + 1; i < count; ++i) {
        const char *cur = sigs[i] ? sigs[i] : "";
        if (strcmp(first, cur) != 0) { all_same = 0; break; }
    }
    if (all_same && !is_polling_sig_fast(first)) {
        if (reason_buf && reason_cap > 0) {
            snprintf(reason_buf, reason_cap,
                     "同一个工具调用已重复 %d 次（%s），疑似原地打转，先停下来。",
                     limit, first);
        }
        return 1;
    }
    if (reason_buf && reason_cap > 0) reason_buf[0] = '\0';
    return 0;
}
