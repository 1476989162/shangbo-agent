#ifndef SHANGBO_AGENT_C_ABI_H
#define SHANGBO_AGENT_C_ABI_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32) || defined(__CYGWIN__)
  #ifdef SHANGBO_BUILD_SHARED
    #define SHANGBO_API __declspec(dllexport)
  #else
    #define SHANGBO_API __declspec(dllimport)
  #endif
#else
  #define SHANGBO_API __attribute__((visibility("default")))
#endif

/* Pure C ABI (zero Node.js dependency) for in-process FFI (.dll / .so / .dylib) */

SHANGBO_API int shangbo_abi_version(void);
SHANGBO_API void shangbo_set_user_data_dir(const char *dir);

/* Returns SafetyTier (0=auto, 1=soft, 2=hard, 3=blocked). Writes reason & category if buffers provided. */
SHANGBO_API int shangbo_audit_hard_lines(
    const char *command,
    char *reason_buf,
    size_t reason_cap,
    char *cat_buf,
    size_t cat_cap
);

/* autonomy_code: 0=strict, 1=balanced, 2=trusted. Returns SafetyTier (0..3). */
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
);

/* Returns 1 if safe inside workspace, 0 otherwise. */
SHANGBO_API int shangbo_is_command_safe(const char *command, const char *workspace);

/* Returns InjectionLevel (0=none, 1=low, 2=high). Writes reason if buffer provided. */
SHANGBO_API int shangbo_scan_injection(
    const char *text,
    char *reason_buf,
    size_t reason_cap
);

/* Returns 1 if stuck (reason written to reason_buf), 0 if healthy. */
SHANGBO_API int shangbo_detect_stuck(
    const char **sigs,
    const int *is_errors,
    int count,
    int limit,
    char *reason_buf,
    size_t reason_cap
);

#ifdef __cplusplus
}
#endif

#endif /* SHANGBO_AGENT_C_ABI_H */
