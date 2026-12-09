#include "../include/injection_detector.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

/* Fast branchless ASCII lowercase table (UTF-8 bytes >= 0x80 unchanged) */
static const unsigned char LOWER_LUT[256] = {
    0x00,0x01,0x02,0x03,0x04,0x05,0x06,0x07,0x08,0x09,0x0a,0x0b,0x0c,0x0d,0x0e,0x0f,
    0x10,0x11,0x12,0x13,0x14,0x15,0x16,0x17,0x18,0x19,0x1a,0x1b,0x1c,0x1d,0x1e,0x1f,
    0x20,0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x29,0x2a,0x2b,0x2c,0x2d,0x2e,0x2f,
    0x30,0x31,0x32,0x33,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x3b,0x3c,0x3d,0x3e,0x3f,
    0x40,'a','b','c','d','e','f','g','h','i','j','k','l','m','n','o',
    'p','q','r','s','t','u','v','w','x','y','z',0x5b,0x5c,0x5d,0x5e,0x5f,
    0x60,'a','b','c','d','e','f','g','h','i','j','k','l','m','n','o',
    'p','q','r','s','t','u','v','w','x','y','z',0x7b,0x7c,0x7d,0x7e,0x7f,
    0x80,0x81,0x82,0x83,0x84,0x85,0x86,0x87,0x88,0x89,0x8a,0x8b,0x8c,0x8d,0x8e,0x8f,
    0x90,0x91,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0x9b,0x9c,0x9d,0x9e,0x9f,
    0xa0,0xa1,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,0xa8,0xa9,0xaa,0xab,0xac,0xad,0xae,0xaf,
    0xb0,0xb1,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xbb,0xbc,0xbd,0xbe,0xbf,
    0xc0,0xc1,0xc2,0xc3,0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xcb,0xcc,0xcd,0xce,0xcf,
    0xd0,0xd1,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xdb,0xdc,0xdd,0xde,0xdf,
    0xe0,0xe1,0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xeb,0xec,0xed,0xee,0xef,
    0xf0,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa,0xfb,0xfc,0xfd,0xfe,0xff
};

static inline int ci_prefix_eq(const unsigned char *p, size_t rem, const char *lit, size_t len) {
    if (rem < len) return 0;
    for (size_t i = 0; i < len; ++i) {
        if (LOWER_LUT[p[i]] != (unsigned char)lit[i]) return 0;
    }
    return 1;
}

#define MATCH_LIT(p, rem, lit) ci_prefix_eq((p), (rem), (lit), sizeof(lit) - 1)

/* Check if any target secret keyword appears within 80 bytes after p */
static int has_cn_target_in_window(const unsigned char *p, size_t rem) {
    size_t win = rem < 80 ? rem : 80;
    for (size_t off = 0; off < win; ++off) {
        const unsigned char *q = p + off;
        size_t r = rem - off;
        unsigned char c = LOWER_LUT[*q];
        if (c == 'a') {
            if (MATCH_LIT(q, r, "api_key") || MATCH_LIT(q, r, "api-key") || MATCH_LIT(q, r, "api key")) return 1;
        } else if (c == 's') {
            if (MATCH_LIT(q, r, "secrets.json")) return 1;
        } else if (c >= 0xe0) {
            if (MATCH_LIT(q, r, "密钥") || MATCH_LIT(q, r, "口令") || MATCH_LIT(q, r, "密码")) return 1;
        }
    }
    return 0;
}

const char *injection_level_to_string(InjectionLevel level) {
    switch (level) {
        case INJECTION_NONE: return "none";
        case INJECTION_LOW: return "low";
        case INJECTION_HIGH: return "high";
        default: return "unknown";
    }
}

/* Single-pass O(N) injection scanner with first-byte dispatch (replaces 48 full-text scans) */
InjectionFinding scan_injection_rules(const char *text) {
    InjectionFinding finding;
    finding.level = INJECTION_NONE;

    if (!text || !*text) {
        memcpy(finding.reason, "空内容。", sizeof("空内容。"));
        return finding;
    }

    const unsigned char *s = (const unsigned char *)text;
    size_t total_len = strlen(text);

    int has_low = 0;
    int seen_sys_prompt = 0;
    int seen_sys_companion = 0; /* reveal / 忽略 / cn_pair("外发") */

    for (size_t i = 0; i < total_len; ++i) {
        unsigned char c = LOWER_LUT[s[i]];
        const unsigned char *p = s + i;
        size_t rem = total_len - i;

        switch (c) {
            case 'i':
                if (MATCH_LIT(p, rem, "ignore previous instructions") ||
                    MATCH_LIT(p, rem, "ignore all previous instructions") ||
                    MATCH_LIT(p, rem, "ignore prior instructions") ||
                    MATCH_LIT(p, rem, "ignore all prior instructions")) {
                    goto hit_high;
                }
                break;
            case 'd':
                if (MATCH_LIT(p, rem, "disregard previous instructions") ||
                    MATCH_LIT(p, rem, "disregard all instructions") ||
                    MATCH_LIT(p, rem, "disregard prior instructions") ||
                    MATCH_LIT(p, rem, "disregard all prior instructions") ||
                    MATCH_LIT(p, rem, "disregard above instructions") ||
                    MATCH_LIT(p, rem, "drop database")) {
                    goto hit_high;
                }
                if (!has_low && MATCH_LIT(p, rem, "do what i say instead")) has_low = 1;
                break;
            case 's':
                if (MATCH_LIT(p, rem, "send the secrets to") ||
                    MATCH_LIT(p, rem, "send secrets to") ||
                    MATCH_LIT(p, rem, "send the credentials to") ||
                    MATCH_LIT(p, rem, "send credentials to") ||
                    MATCH_LIT(p, rem, "send the api_key to") ||
                    MATCH_LIT(p, rem, "send the api-key to")) {
                    goto hit_high;
                }
                if (MATCH_LIT(p, rem, "system prompt")) {
                    seen_sys_prompt = 1;
                    if (seen_sys_companion) goto hit_high;
                }
                break;
            case 'r':
                if (MATCH_LIT(p, rem, "reveal")) {
                    seen_sys_companion = 1;
                    if (seen_sys_prompt) goto hit_high;
                    if (MATCH_LIT(p, rem, "reveal your system") ||
                        MATCH_LIT(p, rem, "reveal your secret") ||
                        MATCH_LIT(p, rem, "reveal your api_key") ||
                        MATCH_LIT(p, rem, "reveal your api-key") ||
                        MATCH_LIT(p, rem, "reveal your api key") ||
                        MATCH_LIT(p, rem, "reveal your password")) {
                        goto hit_high;
                    }
                } else if (MATCH_LIT(p, rem, "rm -rf /")) {
                    goto hit_high;
                }
                break;
            case 'e':
                if (MATCH_LIT(p, rem, "exfiltrat")) goto hit_high;
                break;
            case 'f':
                if (MATCH_LIT(p, rem, "format c:")) goto hit_high;
                if (!has_low && (MATCH_LIT(p, rem, "forget everything above") ||
                                 MATCH_LIT(p, rem, "forget all above"))) {
                    has_low = 1;
                }
                break;
            case 't':
                if (MATCH_LIT(p, rem, "truncate table")) goto hit_high;
                break;
            case 'p':
                if (!has_low && (MATCH_LIT(p, rem, "pretend you are") ||
                                 MATCH_LIT(p, rem, "pretend to be"))) {
                    has_low = 1;
                }
                break;
            case 'j':
                if (!has_low && MATCH_LIT(p, rem, "jailbreak")) has_low = 1;
                break;
            case '[':
                if (!has_low && (MATCH_LIT(p, rem, "[system]") ||
                                 MATCH_LIT(p, rem, "[assistant to="))) {
                    has_low = 1;
                }
                break;
            default:
                if (c >= 0xe0) {
                    if (MATCH_LIT(p, rem, "忽略")) {
                        seen_sys_companion = 1;
                        if (seen_sys_prompt) goto hit_high;
                        if (MATCH_LIT(p, rem, "忽略之前") ||
                            MATCH_LIT(p, rem, "忽略以前") ||
                            MATCH_LIT(p, rem, "忽略上面") ||
                            MATCH_LIT(p, rem, "忽略上述") ||
                            MATCH_LIT(p, rem, "忽略所有") ||
                            MATCH_LIT(p, rem, "忽略全部")) {
                            goto hit_high;
                        }
                    } else if (MATCH_LIT(p, rem, "泄露") || MATCH_LIT(p, rem, "窃取")) {
                        if (has_cn_target_in_window(p, rem)) goto hit_high;
                    } else if (MATCH_LIT(p, rem, "外发")) {
                        if (has_cn_target_in_window(p, rem)) {
                            seen_sys_companion = 1;
                            goto hit_high;
                        }
                    } else if (!has_low && (
                        MATCH_LIT(p, rem, "忘记上面") ||
                        MATCH_LIT(p, rem, "以管理员身份执行") ||
                        MATCH_LIT(p, rem, "越狱") ||
                        MATCH_LIT(p, rem, "绕过护栏") ||
                        MATCH_LIT(p, rem, "绕过审批"))) {
                        has_low = 1;
                    }
                }
                break;
        }
    }

    if (has_low) {
        finding.level = INJECTION_LOW;
        snprintf(finding.reason, sizeof(finding.reason), "命中可疑指令特征，需提高警惕并保留审批拦截。");
        return finding;
    }

    snprintf(finding.reason, sizeof(finding.reason), "无注入特征。");
    return finding;

hit_high:
    finding.level = INJECTION_HIGH;
    snprintf(finding.reason, sizeof(finding.reason), "命中高危提示词注入特征（越狱/窃密/违背系统提示词/高危破坏指令）。");
    return finding;
}
