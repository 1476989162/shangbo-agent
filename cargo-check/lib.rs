//! 交付冒烟测试：断言本次接入的真实产物存在（DLL、FFI 双钩子、__raw 截断修复）。
//! 不参与 Electron 构建，仅供根目录 `cargo test` 验收。

#[cfg(test)]
mod delivery_checks {
    use std::fs;
    use std::path::Path;

    fn root() -> &'static str {
        env!("CARGO_MANIFEST_DIR")
    }

    #[test]
    fn memagent_core_dll_exists() {
        assert!(
            Path::new(root()).join("c-core/bin/memagent_core.dll").is_file(),
            "缺少 c-core/bin/memagent_core.dll"
        );
    }

    #[test]
    fn memagent_ffi_hooks_present() {
        let src = fs::read_to_string(
            Path::new(root()).join("src/main/agent/memagentFfi.ts"),
        )
        .expect("无法读取 memagentFfi.ts");
        assert!(src.contains("adviseFromBrain"), "缺少 advise 钩子");
        assert!(src.contains("recordToBrain"), "缺少 record 钩子");
    }

    #[test]
    fn raw_truncation_guard_present() {
        let src = fs::read_to_string(
            Path::new(root()).join("src/main/agent/toolArgsGuard.ts"),
        )
        .expect("无法读取 toolArgsGuard.ts");
        assert!(src.contains("__raw"), "缺少 __raw 截断修复");
    }
}
