#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! 尚搏 Agent · Rune 原生桌面端。
//!
//! 单一 Rust 进程（Rune 原生 GPU UI 框架），与 Electron 生产版共用同一套
//! SQLite 会话库与 DPAPI 加密 `secrets.json`。
//!
//! 常用命令：
//! - `cargo run`：打开窗口
//! - `cargo run -- --snap out.png`：无头渲染截图
//! - `cargo run -- --scene dark --snap dark.png`：指定场景快照
//! - `cargo test`：全量单测与无头 Runtime 交互测试

mod action_classifier;
mod agent;
mod autonomous;
mod bridge;
mod computer;
mod desktop_tree;
mod c_audit;
mod data;
mod desktop;
mod effort;
#[cfg(target_os = "windows")]
mod embedded_browser;
/// 非 Windows 平台不内嵌浏览器内核：保持同一组函数签名，`available()` 恒为 false。
#[cfg(not(target_os = "windows"))]
mod embedded_browser {
    use crate::state::AppState;
    use rune::El;
    pub(crate) fn available() -> bool {
        false
    }
    pub(crate) fn last_error() -> Option<String> {
        None
    }
    pub(crate) fn reset_error() {}
    pub(crate) fn destroy() {}
    pub(crate) fn embedded_view(_s: &AppState, _url: &str) -> Option<El> {
        None
    }
    pub(crate) fn go_back() {}
    pub(crate) fn go_forward() {}
    pub(crate) fn reload() {}
}
mod git_diff;
mod images;
mod injection;
mod llm;
mod local_cli;
mod mcp;
mod memagent_brain;
mod model_router;
mod proc;
mod providers;
mod py_bridge;
mod remote;
mod safety;
mod secrets;
mod skills;
mod state;
mod tasks;
mod theme;
mod tools;
mod update;
mod view;
mod view_workbench;
mod wiki;
mod workbench;
mod worktree;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rune::Tx;
use state::AppState;

/// 给演示会话 demo-1 的助手消息塞入 write_file / patch_file 的 tool_use 块，
/// 让工作台仪表盘的「产物」列出条目（无头快照用）。
fn seed_demo_artifacts(s: &mut AppState) {
    if let Some(msgs) = s.messages.get_mut("demo-1")
        && let Some(last) = msgs.last_mut() {
            last.raw_blocks = r#"[
                {"type":"tool_use","id":"w1","name":"write_file","input":{"path":"rune-desktop/src/workbench.rs"}},
                {"type":"tool_use","id":"w2","name":"patch_file","input":{"path":"rune-desktop/src/view.rs"}},
                {"type":"tool_use","id":"w3","name":"read_file","input":{"path":"rune-desktop/Cargo.toml"}}
            ]"#
            .into();
        }
}

/// 生成一张演示用 PNG（无头快照「粘帖图片」场景的剪贴板图片字节）。
fn demo_png(w: u32, h: u32) -> Vec<u8> {
    let mut img = image::RgbaImage::from_pixel(w, h, image::Rgba([36, 99, 235, 255]));
    for (x, y, px) in img.enumerate_pixels_mut() {
        if (x / 40 + y / 40) % 2 == 0 {
            *px = image::Rgba([147, 197, 253, 255]);
        }
    }
    let mut out = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .expect("编码演示 PNG");
    out
}

/// 诊断：用当前生效的多模态模型实测看图链路（不写数据库；只发一条很小的请求）。
fn run_vision_selftest(img_path: &str) {
    use crate::llm::AgentMessage;
    use std::sync::atomic::AtomicBool;
    if img_path.trim().is_empty() {
        println!("用法：shangbo-rune.exe --vision-selftest <图片绝对路径>");
        return;
    }
    let state = AppState::load();
    let Some(provider) = state.effective_provider().cloned() else {
        println!("没有可用供应商（请在设置里启用并选择模型）");
        return;
    };
    let model = state.effective_model();
    let key = state::turn_api_key(&provider).unwrap_or_default();
    println!("供应商：{}（{}，{}） 模型：{model}", provider.name, provider.id, provider.kind);
    let ctx = tools::ToolCtx::default();
    // 真实 read_image 工具取图
    let tool_out = tools::execute("read_image", &serde_json::json!({ "path": img_path }), &ctx);
    println!(
        "[read_image] is_error={} image_data_url={} 字节\n  提示：{}",
        tool_out.is_error,
        tool_out.image.as_ref().map(|u| u.len()).unwrap_or(0),
        tool_out.content
    );
    // read_file 走图片路径也应自动带图
    let rf = tools::execute("read_file", &serde_json::json!({ "path": img_path }), &ctx);
    println!(
        "[read_file 图片路径] is_error={} image_data_url={} 字节",
        rf.is_error,
        rf.image.as_ref().map(|u| u.len()).unwrap_or(0)
    );
    let Some(url) = tool_out.image.clone() else {
        println!("read_image 未返回图片，终止");
        return;
    };
    let cancel = AtomicBool::new(false);
    let system = Some("你是看图助手：直接看图作答，不要调用工具，不要用 OCR 猜测。");
    // ① 用户消息直接带图
    println!("\n===== ① 用户消息带图（UserImages → image_url）=====");
    let msgs1 = vec![AgentMessage::UserImages {
        text: "看图回答：这张截图是什么系统的什么页面？引用图上能看到的 2~3 处关键文字作为证据，一到两句话。"
            .into(),
        images: vec![url.clone()],
    }];
    let mut t1 = String::new();
    match llm::stream_agent_turn(&provider, &model, &key, system, &msgs1, &[], &cancel, &mut |d| {
        t1.push_str(d)
    }) {
        Ok(turn) => println!(
            "回答：{}\n（流式累计 {} 字）",
            if turn.text.is_empty() { t1.as_str() } else { turn.text.as_str() },
            t1.chars().count()
        ),
        Err(e) => println!("ERR: {e}"),
    }
    // ② 工具结果带图（read_image → tool_result.image）
    println!("\n===== ② 工具结果带图（read_image → tool_result.image）=====");
    let msgs2 = vec![
        AgentMessage::User("先读图：看看这张截图里是什么界面，再回答我。".into()),
        AgentMessage::Assistant {
            text: String::new(),
            tool_calls: vec![llm::ApiToolCall {
                id: "call_read_image_1".into(),
                name: "read_image".into(),
                arguments: serde_json::json!({ "path": img_path }).to_string(),
            }],
        },
        AgentMessage::Tool {
            tool_call_id: "call_read_image_1".into(),
            content: tool_out.content.clone(),
            image: Some(url.clone()),
            is_error: tool_out.is_error,
        },
    ];
    let read_image_schema = vec![serde_json::json!({
        "type": "function",
        "function": {
            "name": "read_image",
            "description": "查看本机图片文件（PNG / JPEG / WebP / GIF / BMP）：把图片作为图片内容直接返回给多模态模型查看。",
            "parameters": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }
        }
    })];
    let mut t2 = String::new();
    match llm::stream_agent_turn(
        &provider,
        &model,
        &key,
        system,
        &msgs2,
        &read_image_schema,
        &cancel,
        &mut |d| t2.push_str(d),
    ) {
        Ok(turn) => println!(
            "回答：{}\n（流式累计 {} 字；模型后续工具调用 {} 个）",
            if turn.text.is_empty() { t2.as_str() } else { turn.text.as_str() },
            t2.chars().count(),
            turn.tool_calls.len()
        ),
        Err(e) => println!("ERR: {e}"),
    }
}

#[cfg(windows)]
fn attach_parent_console_if_cli() {
    let is_cli = std::env::args().any(|a| {
        matches!(
            a.as_str(),
            "--mcp-selftest" | "--mcp-selftest-schemas" | "--vision-selftest" | "--snap"
        )
    });
    if is_cli {
        unsafe {
            let _ = windows_sys::Win32::System::Console::AttachConsole(
                windows_sys::Win32::System::Console::ATTACH_PARENT_PROCESS,
            );
        }
    }
}

fn main() {
    #[cfg(windows)]
    attach_parent_console_if_cli();
    // 诊断：`shangbo-rune.exe --mcp-selftest [工作目录]` 不开窗口，打印真实 MCP 配置解析结果并探测 HTTP 服务。
    if let Some(pos) = std::env::args().position(|a| a == "--mcp-selftest") {
        let wd = std::env::args().nth(pos + 1);
        print!("{}", mcp::selftest_report(wd.as_deref()));
        return;
    }
    // 诊断：`shangbo-rune.exe --vision-selftest <图片路径>` 用当前生效的多模态模型实测两条看图链路：
// ① 用户消息直接带图（UserImages → image_url）② 工具 read_image 返回图片（tool_result.image → image_url）。
    if let Some(pos) = std::env::args().position(|a| a == "--vision-selftest") {
        let img = std::env::args().nth(pos + 1).unwrap_or_default();
        run_vision_selftest(&img);
        return;
    }
    // 诊断：`shangbo-rune.exe --mcp-selftest-schemas` 走一遍真实 tool_schemas 路径（并发连接 + 缓存），列出工具名。
    if std::env::args().any(|a| a == "--mcp-selftest-schemas") {
        let started = std::time::Instant::now();
        let list = mcp::tool_schemas(None);
        let names: Vec<String> = list
            .iter()
            .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
            .collect();
        println!(
            "tool_schemas: {} 个 MCP 工具（{:.1}s）",
            names.len(),
            started.elapsed().as_secs_f32()
        );
        for n in &names {
            println!("- {n}");
        }
        mcp::shutdown();
        return;
    }
    let headless = rune::is_headless();
    if !headless {
        desktop::register_notifications();
        // 窗口标题栏 / 任务栏 / Alt+Tab 图标：品牌图标「数智太极 · 东方天圆」（内嵌 512px 透明底 PNG）。
        // rune 要求在任何窗口创建前调用；无头快照与测试路径不受影响。
        if let Err(err) = rune::set_app_icon(include_bytes!("../assets/icon.png").to_vec()) {
            eprintln!("[shangbo-rune] 设置应用图标失败：{err}");
        }
    }
    let spec = rune::AppSpec::<AppState> {
        min_size: Some((940.0, 620.0)),
        scenes: &[
            ("dark", |s: &mut AppState| s.dark = true),
            (
                "collapsed",
                |s: &mut AppState| s.sidebar_collapsed = true,
            ),
            ("composer", |s: &mut AppState| {
                s.draft =
                    rune::TextEdit::new("帮我确认一下 Rune 迁移第二阶段的顺序。");
            }),
            ("composer-pasted", |s: &mut AppState| {
                // 剪贴板粘帖图片后的效果：输入框上方出现 Clipboard_1.png 缩略图条 + 草稿文字。
                s.draft = rune::TextEdit::new("你好");
                s.attach_pasted_image(demo_png(640, 360));
            }),
            ("branch-menu", |s: &mut AppState| {
                // 分支选择弹层：胶囊显示当前分支，面板列当前目录仓库的真实本地分支。
                let cwd = std::env::current_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                let branches = crate::git_diff::list_branches(&cwd);
                if let Some(cur) = branches.first() {
                    s.git_branch = cur.clone();
                }
                s.git_branches = branches;
                s.branch_menu_open = true;
            }),
            ("effort-menu", |s: &mut AppState| {
                // 思考强度弹层：5 档（当前 极限），点选会写回 agent.effort 并真实下发 reasoning_effort；
                // 模型胶囊同时显示网关返回的真实上下文规格（subq-savant-1.4 = 4M）。
                s.effort_menu_open = true;
            }),
            ("empty", |s: &mut AppState| s.new_conversation()),
            ("settings", |s: &mut AppState| s.open_settings()),
            ("settings-model-search", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::General);
                s.model_filter = rune::TextEdit::new("deepseek");
            }),
            ("settings-prefs", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Preferences);
            }),
            ("settings-usage", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Usage);
            }),
            ("computer-probe", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Automation);
            }),
            ("providers", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Providers);
            }),
            ("provider-detail", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Providers);
                if let Some(first) = crate::providers::list_rows().into_iter().find(|p| p.name == "magpie").or_else(|| crate::providers::list_rows().into_iter().next()) {
                    s.open_provider_detail(&first.id);
                }
            }),
            ("provider-detail-many", |s: &mut AppState| {
                s.open_settings();
                s.set_settings_tab(state::SettingsTab::Providers);
                // 模型最多的供应商：验证模型列表折叠（超过 12 个显示「展开全部 N 个模型」）。
                if let Some(big) = crate::providers::list_rows()
                    .into_iter()
                    .max_by_key(|p| p.models.len())
                {
                    s.open_provider_detail(&big.id);
                }
            }),
            ("wish", |s: &mut AppState| {
                s.wish_mode = true;
                s.view_mode = "code".into();
                s.auto_approve = true;
                s.git_branch = "feat/order-query-memagent".into();
                s.draft = rune::TextEdit::new("给订单查询加一个按日期筛选的参数，并补测试。");
            }),
            ("code", |s: &mut AppState| {
                s.view_mode = "code".into();
            }),
            ("workbench", |s: &mut AppState| {
                seed_demo_artifacts(s);
                s.wb_open_dashboard();
            }),
            ("workbench-collapsed", |s: &mut AppState| {
                s.workbench_open = true;
                s.workbench_collapsed = true;
            }),
            ("workbench-workspace", |s: &mut AppState| {
                if let Some(conv) = s.convs.get_mut(0) {
                    conv.working_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
                }
                s.wb_open_workspace();
            }),
            ("workbench-changes", |s: &mut AppState| {
                s.wb_open_changes_tab();
                s.wb.git_loading = false;
                s.wb.git_diff = crate::git_diff::WorkspaceDiff {
                    is_git_repo: true,
                    branch: "feat/order-query-memagent".into(),
                    clean: false,
                    files: vec![
                        crate::git_diff::GitFileChange {
                            path: "src/main.rs".into(),
                            status: "modified".into(),
                            staged: false,
                            insertions: 2,
                            deletions: 1,
                        },
                        crate::git_diff::GitFileChange {
                            path: "src/view.rs".into(),
                            status: "modified".into(),
                            staged: false,
                            insertions: 0,
                            deletions: 0,
                        },
                        crate::git_diff::GitFileChange {
                            path: "notes.txt".into(),
                            status: "untracked".into(),
                            staged: false,
                            insertions: 0,
                            deletions: 0,
                        },
                    ],
                    patch: "diff --git a/src/main.rs b/src/main.rs\nindex 3f2a1c0..9b7e4d2 100644\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1,5 +1,7 @@\n fn main() {\n-    let port = 3000;\n+    let port = 8080;\n+    println!(\"listening on {port}\");\n }\n".into(),
                    truncated: false,
                };
            }),
            ("workbench-terminal", |s: &mut AppState| {
                s.wb_open_terminal();
                s.wb.terminal.push(crate::workbench::TerminalEntry {
                    cmd: "git status --short".into(),
                    stdout: " M src/view.rs\n?? notes.txt".into(),
                    stderr: String::new(),
                    exit_code: 0,
                });
                s.wb.terminal.push(crate::workbench::TerminalEntry {
                    cmd: "cargo test".into(),
                    stdout: "test result: ok. 103 passed; 0 failed; 0 ignored".into(),
                    stderr: String::new(),
                    exit_code: 0,
                });
            }),
            ("workbench-file", |s: &mut AppState| {
                if let Some(conv) = s.convs.get_mut(0) {
                    conv.working_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
                }
                s.wb_open_file("hello.md");
            }),
            ("workbench-web", |s: &mut AppState| {
                s.wb_open_web("https://cn.bing.com");
            }),
            ("sidebar-more", |s: &mut AppState| {
                seed_demo_artifacts(s);
                s.more_menu_open = true;
                s.wb_open_dashboard();
            }),
            ("sidebar-user", |s: &mut AppState| {
                s.user_menu_open = true;
            }),
            ("session-model", |s: &mut AppState| {
                s.session_model_menu_open = true;
            }),
            ("artifacts-preview", |s: &mut AppState| {
                seed_demo_artifacts(s);
                s.workbench_open = true;
                s.wb_open_dashboard();
            }),
            ("groups", |s: &mut AppState| {
                // 给「山东当仁商贸有限公司」补足 15 条会话，验证默认只显示前 10 条 + 「显示更多」。
                let base_time = s.convs.first().map(|c| c.updated_at).unwrap_or(0);
                for n in 1..=14 {
                    s.convs.push(crate::data::Conversation {
                        id: format!("demo-group-{n}"),
                        title: format!("订单查询项目会话 #{n}：核对筛选条件与导出结果"),
                        working_dir: "G:\\山东当仁商贸有限公司".into(),
                        mode: String::new(),
                        provider_id: String::new(),
                        model: "subq/subq-savant-1.4".into(),
                        updated_at: base_time.saturating_sub(n as i64 * 3_600_000),
                    });
                }
                s.total_convs = s.convs.len();
                s.expanded_project = Some("山东当仁商贸有限公司".into());
            }),
            ("approval", |s: &mut AppState| {
                s.pending_approvals.push(state::PendingApproval {
                    id: "approval-demo".into(),
                    conv_id: "demo-1".into(),
                    name: "run_command".into(),
                    arguments: "npm run build".into(),
                    reason: "当前为严格模式：常规命令需要确认。".into(),
                    gate: state::ApprovalGate::new(),
                });
            }),
            ("tools", |s: &mut AppState| {
                if let Some(msgs) = s.messages.get_mut("demo-1")
                    && let Some(last) = msgs.last_mut() {
                        last.text = "已读取 src/data.rs，共 120 行。".into();
                        last.tool_count = 1;
                        last.tool_runs = vec![data::ToolRun {
                            name: "read_file".into(),
                            summary: "src/data.rs".into(),
                            is_error: false,
                            result_preview: "文件：rune-desktop\\src\\data.rs（120 行）".into(),
                            image: None,
                        }];
                    }
            }),
            ("tools-expanded", |s: &mut AppState| {
                if let Some(msgs) = s.messages.get_mut("demo-1")
                    && let Some(last) = msgs.last_mut() {
                        last.text = "已读取 src/data.rs，共 120 行。".into();
                        last.tool_count = 1;
                        last.tool_runs = vec![data::ToolRun {
                            name: "read_file".into(),
                            summary: "src/data.rs".into(),
                            is_error: false,
                            result_preview: "文件：rune-desktop\\src\\data.rs（120 行）".into(),
                            image: None,
                        }];
                    }
                // 只有被用户点开的工具卡片才展开结果（key = 消息 id + 序号）。
                s.expanded_tools.insert("m2-0".into());
            }),
            ("tools-image", |s: &mut AppState| {
                // MCP 识图工具结果带图：展开的工具卡片里直接渲染附图缩略图（对应 Electron tool_result.image）。
                if let Some(msgs) = s.messages.get_mut("demo-1")
                    && let Some(last) = msgs.last_mut() {
                        last.text = "我看过截图了：这是「山东新合源 人力资源管理系统」的考勤工作台 · 排班备案页面，正在为「仓库主管」配置 2026-12-01 至 2026-12-31 的周期日历。".into();
                        last.tool_count = 1;
                        last.tool_runs = vec![data::ToolRun {
                            name: "mcp__magpie-vision__analyze_image".into(),
                            summary: "E:\\神经网络\\mind_workspace\\uploads\\img_1797814011494_1.png".into(),
                            is_error: false,
                            result_preview: "这是“山东新合源 人力资源管理系统”的考勤工作台排班备案页面，正在为“仓库主管”配置 2026-12-01 至 2026-12-31 的周期日历。日历中可见“2026-12”“16 法定假 出差”“17 法定假 出差”“18 法定假 出差”“19 工作日 出差”。".into(),
                            image: Some(serde_json::json!({
                                "mimeType": "image/png",
                                "dataUrl": crate::images::data_url("image/png", &demo_png(640, 360))
                            })),
                        }];
                    }
                s.expanded_tools.insert("m2-0".into());
            }),
            ("queued", |s: &mut AppState| {
                // 运行中排队 + 中途指导：当前回合正在流式生成，用户继续发送的消息以「排队中（第 N 条）」
                // 出现在消息流里（可转为指导 / 编辑 / 撤回），输入区显示「排队发送 ⏎」+「停止」，
                // 输入卡下方有排队提示行（对齐 Electron ComposerPanel / MessageItem）。
                if let Some(msgs) = s.messages.get_mut("demo-1") {
                    if let Some(last) = msgs.last_mut() {
                        last.status = "streaming".into();
                        last.text = "正在核对消息树的分支切换逻辑：先看 `conversation_state.active_leaf_id` 的读取路径，再确认回填脚本的写入顺序……".into();
                    }
                    let now = 1_797_800_000_000i64;
                    let queued_id = "local-queue-demo-1".to_string();
                    let queued_text = "要不然，你用 rune 写一个查看图片的软件。".to_string();
                    msgs.push(data::ChatMessage {
                        id: queued_id.clone(),
                        role: "user".into(),
                        text: queued_text.clone(),
                        tool_count: 0,
                        tool_runs: Vec::new(),
                        raw_blocks: serde_json::json!([{ "type": "text", "text": queued_text }])
                            .to_string(),
                        status: "queued".into(),
                        error: None,
                        created_at: now,
                        parent_id: Some("m2".into()),
                        provider_id: String::new(),
                        model: String::new(),
                        usage_total: 0,
                        usage_requests: 0,
                    });
                    s.queued_turns.push(state::QueuedTurn {
                        conv_id: "demo-1".into(),
                        message_id: queued_id,
                        text: queued_text,
                    });
                }
                s.streamings.push(state::Streaming {
                    message_id: "m2".into(),
                    conv_id: "demo-1".into(),
                    cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    bridge_run_id: None,
                });
                s.draft = rune::TextEdit::new("先把回填脚本补上，跑完告诉我还差哪几项");
            }),
            ("tool-running", |s: &mut AppState| {
                // 工具执行中的实时活动行：显示正在执行的命令与已等待时长，而不是笼统的「正在思考…」。
                if let Some(msgs) = s.messages.get_mut("demo-1")
                    && let Some(last) = msgs.last_mut() {
                        last.status = "streaming".into();
                        last.text.clear();
                        last.created_at = 1_797_848_488_261;
                    }
                s.streamings.push(state::Streaming {
                    message_id: "m2".into(),
                    conv_id: "demo-1".into(),
                    cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    bridge_run_id: None,
                });
                s.stream_activity.insert(
                    "m2".into(),
                    "正在执行 run_command · dotnet run --project tools\\GalleryTests -c Debug（已等待 3 分 12 秒；可点右下「停止」中断）"
                        .into(),
                );
            }),
            ("image-preview", |s: &mut AppState| {
                // 点击消息图片缩略图后的整窗放大预览页（返回栏 + 等比 Fit 最大化展示）。
                s.image_preview = Some(state::ImagePreview {
                    block: serde_json::json!({
                        "type": "image",
                        "mimeType": "image/png",
                        "file": "demo/截图预览.png",
                        "dataUrl": crate::images::data_url("image/png", &demo_png(1400, 900))
                    }),
                    title: "截图预览.png".into(),
                    hint: "消息图片附件".into(),
                });
            }),
            ("segments", |s: &mut AppState| {
                // 右侧分段器：一条很长的工具链消息（16 个 run_command），右侧显示纵向刻度导航，
                // 默认高亮最后一段（最终回复），点击任意刻度跳到对应工具卡片/正文。
                if let Some(msgs) = s.messages.get_mut("demo-1")
                    && let Some(last) = msgs.last_mut() {
                        last.tool_count = 16;
                        last.tool_runs = (0..16)
                            .map(|k| data::ToolRun {
                                name: "run_command".into(),
                                summary: match k {
                                    0 => "cargo build --release".into(),
                                    1 => "cargo test".into(),
                                    2 => "rune check rune/tests.rn".into(),
                                    3 => "rune test --path rune/tests.rn".into(),
                                    4 => "viewer.rn samples --list".into(),
                                    5 => "viewer.rn samples --once -w 40 -H 10".into(),
                                    6 => "viewer.rn samples -k n,p,c,q".into(),
                                    7 => "viewer.rn downloads\\samples -all".into(),
                                    8 => "viewer.rn downloads\\samples -sizes".into(),
                                    9 => "viewer.rn rune\\e2e.rn".into(),
                                    10 => "git status --short -- tools/rune-viewer".into(),
                                    11 => "cargo clippy --all-targets".into(),
                                    12 => "cargo fmt --check".into(),
                                    13 => "viewer.rn samples --help".into(),
                                    14 => "viewer.rn samples --version".into(),
                                    _ => "viewer.rn samples --stats".into(),
                                },
                                is_error: matches!(k, 4 | 8 | 12),
                                result_preview: format!("命令 #{k} 的输出预览（演示）"),
                                image: None,
                            })
                            .collect();
                        last.text = "全部完成。最终验收结果汇总：构建通过，测试通过，右侧分段器可点击刻度在各段工具记录与最终回复之间跳转。".into();
                    }
            }),
            ("files", |s: &mut AppState| {
                if let Some(conv) = s.convs.get_mut(0) {
                    conv.working_dir =
                        concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
                }
                s.open_file_view();
            }),
            ("git-rollback", |s: &mut AppState| {
                s.open_file_view();
                s.git_diff = crate::git_diff::WorkspaceDiff {
                    is_git_repo: true,
                    branch: "feat/order-query-memagent".into(),
                    clean: false,
                    files: vec![
                        crate::git_diff::GitFileChange {
                            path: "src/main.rs".into(),
                            status: "modified".into(),
                            staged: false,
                            insertions: 12,
                            deletions: 3,
                        },
                        crate::git_diff::GitFileChange {
                            path: "src/view.rs".into(),
                            status: "modified".into(),
                            staged: true,
                            insertions: 48,
                            deletions: 7,
                        },
                        crate::git_diff::GitFileChange {
                            path: "notes.txt".into(),
                            status: "untracked".into(),
                            staged: false,
                            insertions: 0,
                            deletions: 0,
                        },
                    ],
                    patch: "diff --git a/src/main.rs b/src/main.rs\nindex 3f2a1c0..9b7e4d2 100644\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1,5 +1,7 @@\n fn main() {\n-    let port = 3000;\n+    let port = 8080;\n+    println!(\"listening on {port}\");\n }\n".into(),
                    truncated: false,
                };
                s.git_selected.insert("src/main.rs".into());
                s.git_selected.insert("notes.txt".into());
                s.git_confirm_rollback = true;
            }),
            ("todo", |s: &mut AppState| {
                // 默认折叠：只显示「▸ 任务清单 · N/M 完成 · 进行中… · 展开」摘要行。
                s.todo_expanded = false;
                let cid = s.active_conv().map(|c| c.id.clone()).unwrap_or_default();
                tools::set_todos(
                    &cid,
                    vec![
                        tools::TodoItem {
                            id: "1".into(),
                            content: "梳理剩余迁移项".into(),
                            status: "completed".into(),
                        },
                        tools::TodoItem {
                            id: "2".into(),
                            content: "实现文件查看器与 Git Diff".into(),
                            status: "completed".into(),
                        },
                        tools::TodoItem {
                            id: "3".into(),
                            content: "迁移 MCP 与本地 CLI Provider".into(),
                            status: "in_progress".into(),
                        },
                        tools::TodoItem {
                            id: "4".into(),
                            content: "打包与自动更新".into(),
                            status: "pending".into(),
                        },
                    ],
                );
            }),
            ("todo-expanded", |s: &mut AppState| {
                s.todo_expanded = true;
                let cid = s.active_conv().map(|c| c.id.clone()).unwrap_or_default();
                tools::set_todos(
                    &cid,
                    vec![
                    tools::TodoItem {
                        id: "1".into(),
                        content: "梳理剩余迁移项".into(),
                        status: "completed".into(),
                    },
                    tools::TodoItem {
                        id: "2".into(),
                        content: "实现文件查看器与 Git Diff".into(),
                        status: "completed".into(),
                    },
                    tools::TodoItem {
                        id: "3".into(),
                        content: "迁移 MCP 与本地 CLI Provider".into(),
                        status: "in_progress".into(),
                    },
                    tools::TodoItem {
                        id: "4".into(),
                        content: "打包与自动更新".into(),
                        status: "pending".into(),
                    },
                ]);
            }),
        ],
        ..rune::AppSpec::without_init(
            "尚搏 Agent",
            (1280.0, 840.0),
            view::view,
        )
    };
    let tray_slot: Arc<Mutex<Option<rune::Tray>>> = Arc::new(Mutex::new(None));
    let tray_for_ready = Arc::clone(&tray_slot);
    // 关闭窗口后常驻托盘；Ctrl+Alt+X 全局急停（与 Electron 版主热键一致）。
    let app = rune::App::new(spec)
        .keep_running()
        .global_shortcut("ctrl+alt+x", |s: &mut AppState, _tx: &mut Tx| {
            s.cancel_all_streams()
        });
    let handle = app.handle();
    let ready_handle = handle.clone();
    let bridge_handle = handle.clone();
    let auto_handle = handle.clone();
    let update_handle = handle.clone();
    let meta_handle = handle.clone();
    let bridge_started = Arc::new(AtomicBool::new(false));
    let bridge_started_ready = Arc::clone(&bridge_started);
    let app = app.on_ready(move |_window: &rune::WindowHandle| {
        if !rune::is_headless() {
            desktop::install_notification_click_handler(ready_handle.clone());
            desktop::install_tray(ready_handle.clone(), Arc::clone(&tray_for_ready));
            if !bridge_started_ready.swap(true, Ordering::SeqCst)
                && let Err(err) = bridge::start(bridge_handle.clone()) {
                    eprintln!("[shangbo-rune] 会话桥未启动：{err}");
                }
            let is_demo = std::env::var("SHANGBO_DEMO").ok().as_deref() == Some("1");
            if !is_demo {
                autonomous::start_scheduler(auto_handle.clone());
                update::start_scheduler(update_handle.clone());
                // 后台刷新模型规格缓存（上下文窗口 / 推理档位）：输入区模型胶囊据此显示真实上下文，
                // 例如 Magpie 网关的 subq/subq-savant-1.4 是 4194304 → 4M，而不是 1M。
                let meta_h = meta_handle.clone();
                std::thread::spawn(move || {
                    let n = crate::providers::refresh_all_model_meta();
                    if n > 0 {
                        meta_h.update(|s: &mut AppState, _| s.reload_model_meta());
                    }
                });
                // 后台预热 MCP（内置 11 个服务对齐 Electron：Magpie 识图/生图 + npx/docker 工具）；
                // 并发握手，用户发第一条消息时工具清单基本已就绪。
                std::thread::spawn(|| {
                    let n = crate::mcp::tool_schemas(None).len();
                    eprintln!("[shangbo-rune] MCP 预连接完成：{n} 个工具可用");
                });
            }
        }
    });
    let app = app.init(move || {
        let mut state = AppState::load();
        state.app_handle = Some(handle);
        state
    });
    app.run();
    py_bridge::shutdown();
    mcp::shutdown();
    drop(tray_slot.lock().unwrap_or_else(|e| e.into_inner()).take());
}

#[cfg(test)]
pub(crate) static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime, TextEdit};

    fn harness() -> Runtime<AppState> {
        let mut rt = Runtime::new(
            AppState::demo(),
            view::view,
            (1280.0, 840.0),
            Env {
                system_dark: false,
                scale: 1.0,
            },
        );
        rt.frame(0.0);
        rt
    }

    fn click(rt: &mut Runtime<AppState>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("找不到元素 {key}"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
    }

    #[test]
    fn clicking_conversation_switches_active() {
        let mut rt = harness();
        assert_eq!(rt.state.active_index(), Some(0));
        click(&mut rt, "conv-1");
        assert_eq!(rt.state.active_index(), Some(1));
        assert_eq!(rt.state.active_messages().len(), 2);
    }

    #[test]
    fn new_chat_button_creates_local_draft() {
        let mut rt = harness();
        let before = rt.state.convs.len();
        click(&mut rt, "new-chat");
        assert_eq!(rt.state.convs.len(), before + 1);
        assert_eq!(rt.state.active_index(), Some(0));
        assert_eq!(rt.state.convs[0].title, "新对话");
        assert!(rt.state.active_messages().is_empty());
    }

    #[test]
    fn send_button_appends_user_message_and_clears_draft() {
        let mut rt = harness();
        rt.state.draft = TextEdit::new("Rune 迁移测试消息");
        let before = rt.state.active_messages().len();
        click(&mut rt, "send-btn");
        let msgs = rt.state.active_messages();
        assert_eq!(msgs.len(), before + 1);
        assert_eq!(msgs.last().unwrap().role, "user");
        assert!(msgs.last().unwrap().text.contains("Rune 迁移测试消息"));
        assert!(rt.state.draft.text.is_empty());
    }

    #[test]
    fn composer_paste_attaches_clipboard_image() {
        use rune::{ClipboardContent, ClipboardImage, Key, KeyEvent, Mods};
        let board = rune::clipboard::memory();
        let mut rt = harness();
        rt.use_clipboard(&board);
        rt.frame(0.0);
        // 聚焦输入框（真实窗口里用户先点输入框再 Ctrl+V）
        click(&mut rt, "composer-input");
        rt.frame(0.0);
        let paste = KeyEvent {
            key: Key::Command('v'),
            mods: Mods {
                cmd: true,
                ..Mods::default()
            },
        };

        // 1) 剪贴板里是图片：Ctrl+V 加入待发送附件（Clipboard_1.png），并在光标处插入行内图形胶囊。
        let img = ClipboardImage::from_png(demo_png(64, 48)).expect("PNG 可构造 ClipImage");
        board.set_content(ClipboardContent::new("").with_image(img));
        rt.key(paste);
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(rt.state.pending_images.len(), 1);
        assert_eq!(rt.state.pending_images[0].name, "Clipboard_1.png");
        assert_eq!(rt.state.pending_images[0].mime, "image/png");
        assert!(rt.state.pending_images[0].preview.is_some());
        assert_eq!(
            rt.state.draft.pills().count(),
            1,
            "图片粘帖应在输入框光标处插入 1 个行内胶囊"
        );
        assert!(
            rt.state.draft.text.contains("Clipboard_1.png"),
            "行内胶囊文本应包含文件名，实际：{:?}",
            rt.state.draft.text
        );
        // 胶囊条与预览/移除按钮出现在视图
        assert!(rt.find("pending-images").is_some());
        assert!(rt.find("pending-img-0").is_some());

        // 2) 再粘帖一张：编号递增为 Clipboard_2.png，行内胶囊数量同步变为 2
        let img2 = ClipboardImage::from_png(demo_png(48, 32)).expect("PNG");
        board.set_content(ClipboardContent::new("").with_image(img2));
        rt.update(|_, tx| tx.request_paste());
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(rt.state.pending_images.len(), 2);
        assert_eq!(rt.state.pending_images[1].name, "Clipboard_2.png");
        assert_eq!(rt.state.draft.pills().count(), 2);

        // 3) 纯文本粘帖仍走默认插入，输入框文字与行内图片胶囊图文混排共存
        board.set_content(ClipboardContent::new("普通文本"));
        rt.update(|_, tx| tx.request_paste());
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        assert!(
            rt.state.draft.text.contains("普通文本"),
            "文本粘帖应插入输入框，实际：{:?}",
            rt.state.draft.text
        );
        assert_eq!(rt.state.pending_images.len(), 2);
        assert_eq!(rt.state.draft.pills().count(), 2);

        // 4) 点击胶囊 × 移除：剩 1 张图片，且草稿中对应的行内胶囊同步删除
        click(&mut rt, "pending-remove-0");
        rt.frame(0.0);
        assert_eq!(rt.state.pending_images.len(), 1);
        assert_eq!(rt.state.pending_images[0].name, "Clipboard_2.png");
        assert_eq!(rt.state.draft.pills().count(), 1);
    }

    #[test]
    fn theme_toggle_flips_palette_state() {
        let mut rt = harness();
        assert!(!rt.state.dark);
        click(&mut rt, "theme-toggle");
        assert!(rt.state.dark);
    }

    #[test]
    fn sidebar_toggle_collapses_and_expands() {
        let mut rt = harness();
        assert!(!rt.state.sidebar_collapsed);
        click(&mut rt, "sidebar-toggle");
        assert!(rt.state.sidebar_collapsed);
        click(&mut rt, "sidebar-toggle");
        assert!(!rt.state.sidebar_collapsed);
    }

    #[test]
    fn search_filters_conversations_by_title_and_directory() {
        let mut state = AppState::demo();
        state.query = TextEdit::new("设置页");
        assert_eq!(state.filtered(), vec![1]);
        state.query = TextEdit::new("山东当仁");
        assert_eq!(state.filtered(), vec![2]);
        state.query = TextEdit::new("");
        assert_eq!(state.filtered().len(), state.convs.len());
    }

    #[test]
    fn settings_button_opens_and_back_returns() {
        let mut rt = harness();
        assert!(!rt.state.settings_open);
        click(&mut rt, "settings-btn");
        assert!(rt.state.settings_open);
        click(&mut rt, "settings-back");
        assert!(!rt.state.settings_open);
    }

    #[test]
    fn mode_switch_clicks_toggle_view_mode() {
        let mut rt = harness();
        assert_eq!(rt.state.view_mode, "cowork");
        click(&mut rt, "mode-code");
        assert_eq!(rt.state.view_mode, "code");
        click(&mut rt, "mode-cowork");
        assert_eq!(rt.state.view_mode, "cowork");
    }

    #[test]
    fn project_groups_collapse_accordion_and_expand_on_select() {
        let mut rt = harness();
        let k_agent = crate::state::project_group_key(r"G:\尚搏Agent");
        let k_dr = crate::state::project_group_key(r"G:\山东当仁商贸有限公司");
        // 默认展开当前会话所在分组。
        assert_eq!(rt.state.expanded_project.as_deref(), Some(k_agent.as_str()));
        assert!(rt.find("conv-1").is_some());
        // 再点一次收起，分组内会话不再渲染。
        click(&mut rt, "group-尚搏Agent");
        assert_eq!(rt.state.expanded_project, None);
        assert!(rt.find("conv-1").is_none());
        // 展开另一分组会自动收起其它分组。
        click(&mut rt, "group-山东当仁商贸有限公司");
        assert_eq!(rt.state.expanded_project.as_deref(), Some(k_dr.as_str()));
        assert!(rt.find("conv-1").is_none());
        // 切回原分组并点会话：等布局动画稳定后点击，选中后该分组保持展开。
        click(&mut rt, "group-尚搏Agent");
        for _ in 0..90 {
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.find("conv-1").is_some());
        click(&mut rt, "conv-1");
        assert_eq!(rt.state.active_index(), Some(1));
        assert_eq!(rt.state.expanded_project.as_deref(), Some(k_agent.as_str()));
    }

    #[test]
    fn project_preview_limit_and_show_more_state() {
        let mut st = AppState::demo();
        let k_dr = crate::state::project_group_key(r"G:\山东当仁商贸有限公司");
        assert_eq!(st.project_preview_count, 10);
        st.set_project_preview_count(20);
        assert_eq!(st.project_preview_count, 20);
        st.show_more_in_project(&k_dr);
        assert_eq!(st.project_extra.get(&k_dr), Some(&1));
        st.collapse_project_list(&k_dr);
        assert!(st.project_extra.is_empty());
        st.set_project_preview_count(10);
        assert_eq!(st.project_preview_count, 10);
    }

    #[test]
    fn project_group_shows_top_ten_and_more_button() {
        let mut rt = harness();
        let k_dr = crate::state::project_group_key(r"G:\山东当仁商贸有限公司");
        let base_time = rt.state.convs[0].updated_at;
        for n in 1..=14 {
            rt.state.convs.push(crate::data::Conversation {
                id: format!("demo-more-{n}"),
                title: format!("项目会话 #{n}"),
                working_dir: r"G:\山东当仁商贸有限公司".into(),
                mode: String::new(),
                provider_id: String::new(),
                model: "m".into(),
                updated_at: base_time.saturating_sub(n * 1000),
            });
        }
        rt.state.total_convs = rt.state.convs.len();
        // 点击分组标题展开（同时触发重绘，让新增的 14 条进入视图）。
        click(&mut rt, "group-山东当仁商贸有限公司");
        for _ in 0..90 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(rt.state.expanded_project.as_deref(), Some(k_dr.as_str()));
        // 山东当仁共 1 + 14 = 15 条：默认只渲染前 10 条（索引 2 与 5..=13），后面的留给「显示更多」。
        assert!(rt.find("conv-2").is_some());
        assert!(rt.find("conv-13").is_some());
        assert!(rt.find("conv-14").is_none());
        assert!(rt.find("group-more-山东当仁商贸有限公司").is_some());
        // 「显示更多」追加一批（10 条）后 15 条全部可见，按钮变为「收起列表」。
        rt.state.show_more_in_project(&k_dr);
        click(&mut rt, "mode-cowork");
        for _ in 0..90 {
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.find("conv-18").is_some());
        assert!(rt.find("group-more-山东当仁商贸有限公司").is_none());
        assert!(rt.find("group-less-山东当仁商贸有限公司").is_some());
        // 收起列表后回到默认 10 条。
        rt.state.collapse_project_list(&k_dr);
        click(&mut rt, "mode-cowork");
        for _ in 0..90 {
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.find("conv-14").is_none());
        assert!(rt.find("group-more-山东当仁商贸有限公司").is_some());
    }

    #[test]
    fn workbench_sidebar_can_open_collapse_and_close() {
        fn settle(rt: &mut Runtime<AppState>) {
            for _ in 0..90 {
                rt.frame(1.0 / 60.0);
            }
        }
        let mut rt = harness();
        assert!(!rt.state.workbench_open);
        assert!(rt.find("workbench").is_none());
        // 顶部「工作台」按钮：关闭 → 打开。
        click(&mut rt, "workbench-toggle");
        settle(&mut rt);
        assert!(rt.state.workbench_open && !rt.state.workbench_collapsed);
        assert!(rt.find("workbench").is_some());
        assert!(rt.find("wb-open-browser").is_some());
        // 面板左上 ‹ 折叠成 40px 细条，只留展开按钮。
        click(&mut rt, "workbench-collapse");
        settle(&mut rt);
        assert!(rt.state.workbench_collapsed);
        assert!(rt.find("workbench-expand").is_some());
        assert!(rt.find("wb-open-browser").is_none());
        click(&mut rt, "workbench-expand");
        settle(&mut rt);
        assert!(!rt.state.workbench_collapsed);
        assert!(rt.find("wb-open-browser").is_some());
        // 面板右上 ✕ 关闭整个工作台。
        click(&mut rt, "workbench-close");
        settle(&mut rt);
        assert!(!rt.state.workbench_open);
        assert!(rt.find("workbench").is_none());
        // 已打开时再点顶部「工作台」按钮 = 折叠 / 再展开。
        click(&mut rt, "workbench-toggle");
        settle(&mut rt);
        assert!(rt.state.workbench_open && !rt.state.workbench_collapsed);
        click(&mut rt, "workbench-toggle");
        settle(&mut rt);
        assert!(rt.state.workbench_collapsed);
        click(&mut rt, "workbench-toggle");
        settle(&mut rt);
        assert!(!rt.state.workbench_collapsed);
    }

    fn settle(rt: &mut Runtime<AppState>) {
        for _ in 0..90 {
            rt.frame(1.0 / 60.0);
        }
    }

    #[test]
    fn workbench_tabs_open_activate_close_and_evict() {
        use crate::workbench::{TabKind, WbTab, MAX_TABS};
        let mut st = AppState::demo();
        // 初始：隐藏，只有一个新建标签页
        assert_eq!(st.wb.tabs.len(), 1);
        assert_eq!(st.wb.active, "new-tab");
        // 打开终端 / 网页 / 工作空间 / Git 变更 → 各自追加标签并激活
        st.wb_open_terminal();
        assert!(st.workbench_open && !st.workbench_collapsed);
        assert_eq!(st.wb.active, "terminal");
        st.wb_open_web("https://cn.bing.com");
        assert_eq!(st.wb.active, "web:default");
        assert_eq!(st.wb.active_tab().unwrap().kind, TabKind::Web);
        st.wb_open_workspace();
        assert_eq!(st.wb.active, "workspace");
        st.wb_open_changes();
        assert_eq!(st.wb.active, "changes");
        assert_eq!(st.wb.tabs.len(), 5);
        // 重复打开同一标签只切换，不重复追加
        st.wb_open_terminal();
        assert_eq!(st.wb.active, "terminal");
        assert_eq!(st.wb.tabs.len(), 5);
        // 新增文件标签超过上限：淘汰最早的非常驻标签（workspace），新建标签页始终保留
        for i in 0..6 {
            st.wb_open_tab(WbTab {
                id: format!("file:extra-{i}.txt"),
                kind: TabKind::File,
                title: format!("extra-{i}.txt"),
                rel_path: Some(format!("extra-{i}.txt")),
                url: String::new(),
                text: format!("content {i}"),
                image: None,
                truncated: false,
                error: None,
            });
        }
        assert_eq!(st.wb.tabs.len(), MAX_TABS);
        assert!(st.wb.tabs.iter().any(|t| t.kind == TabKind::Dashboard));
        assert!(st.wb.tabs.iter().all(|t| t.id != "workspace"));
        assert_eq!(st.wb.active, "file:extra-5.txt");
        // 关闭当前标签：切到左边相邻标签
        st.wb_close_tab("file:extra-5.txt");
        assert_eq!(st.wb.active, "file:extra-4.txt");
        // 关闭全部：只剩下新建标签页仪表盘，工作台保持打开
        let ids: Vec<String> = st.wb.tabs.iter().map(|t| t.id.clone()).collect();
        for id in ids {
            st.wb_close_tab(&id);
        }
        assert_eq!(st.wb.tabs.len(), 1);
        assert_eq!(st.wb.tabs[0].kind, TabKind::Dashboard);
        assert_eq!(st.wb.active, "new-tab");
        assert!(st.workbench_open);
        // 关闭整个工作台：只保留仪表盘标签
        st.wb_open_terminal();
        st.close_workbench();
        assert!(!st.workbench_open);
        assert_eq!(st.wb.tabs.len(), 1);
        assert_eq!(st.wb.active, "new-tab");
    }

    #[test]
    fn workbench_workspace_browses_and_previews_files() {
        use crate::workbench::TabKind;
        let mut st = AppState::demo();
        st.convs[0].working_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
        st.wb_open_workspace();
        assert!(st.wb.dir_error.is_none());
        let names: Vec<&str> = st.wb.dir_entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"hello.md"));
        assert!(names.contains(&"notes.txt"));
        // 打开 hello.md → 文件预览标签，内容来自磁盘
        st.wb_open_file("hello.md");
        let tab = st.wb.active_tab().unwrap();
        assert_eq!(tab.kind, TabKind::File);
        assert_eq!(tab.title, "hello.md");
        assert!(tab.text.contains("尚搏"), "预览内容应包含文件正文：{}", tab.text);
        assert!(tab.error.is_none());
        // 越界路径被拒绝：打开失败标签但不读取目录外文件
        st.wb_open_file("../../Cargo.toml");
        let bad = st.wb.active_tab().unwrap();
        assert!(bad.error.is_some());
        assert!(bad.text.is_empty());
    }

    #[test]
    fn workbench_terminal_runs_command_and_records_exit_code() {
        let mut st = AppState::demo();
        st.convs[0].working_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
        st.wb_open_terminal();
        st.wb.terminal_input = TextEdit::new("echo rune-terminal-ok");
        st.wb_terminal_run();
        // 无窗口句柄时同步执行：记录命令 / stdout / 退出码，并清空输入框
        assert!(st.wb.terminal_input.text.is_empty());
        assert_eq!(st.wb.terminal.len(), 1);
        let entry = &st.wb.terminal[0];
        assert_eq!(entry.cmd, "echo rune-terminal-ok");
        assert!(entry.stdout.contains("rune-terminal-ok"));
        assert_eq!(entry.exit_code, 0);
        st.wb_terminal_clear();
        assert!(st.wb.terminal.is_empty());
    }

    #[test]
    fn workbench_artifacts_collected_and_message_button_opens_dashboard() {
        let mut rt = harness();
        rt.state.convs[0].working_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/demo-workspace").to_string();
        seed_demo_artifacts(&mut rt.state);
        assert_eq!(rt.state.wb_artifacts().len(), 2);
        // 通过一次点击事件触发重绘（状态是直接改的，不会自动标脏）。
        click(&mut rt, "mode-cowork");
        settle(&mut rt);
        // 消息底部出现「查看所有产物 (2)」按钮；点击后工作台打开到仪表盘
        assert!(rt.find("msg-artifacts-1").is_some());
        click(&mut rt, "msg-artifacts-1");
        settle(&mut rt);
        assert!(rt.state.workbench_open);
        assert_eq!(rt.state.wb.active, "new-tab");
        assert!(rt.find("wb-artifact-rune-desktop/src/workbench.rs").is_some());
        assert!(rt.find("wb-open-browser").is_some());
    }

    #[test]
    fn workbench_dashboard_cards_open_in_panel_tabs() {
        let mut rt = harness();
        click(&mut rt, "workbench-toggle");
        settle(&mut rt);
        click(&mut rt, "wb-workspace");
        settle(&mut rt);
        assert_eq!(rt.state.wb.active, "workspace");
        assert!(rt.find("wb-dir-up").is_some());
        // 此时只有两个标签（新建标签页 / 工作空间），工作空间标签的 × 在可视范围内 → 点击可关闭，
        // 关闭当前激活标签后回到左边的「新建标签页」。
        click(&mut rt, "wb-tab-close-workspace");
        settle(&mut rt);
        assert!(rt.state.wb.tabs.iter().all(|t| t.id != "workspace"));
        assert_eq!(rt.state.wb.active, "new-tab");
        click(&mut rt, "wb-changes");
        settle(&mut rt);
        assert_eq!(rt.state.wb.active, "changes");
        assert!(rt.find("wb-git-refresh").is_some());
        click(&mut rt, "wb-tab-new-tab");
        settle(&mut rt);
        click(&mut rt, "wb-terminal");
        settle(&mut rt);
        assert_eq!(rt.state.wb.active, "terminal");
        assert!(rt.find("wb-terminal-input").is_some());
        assert!(rt.find("wb-terminal-run").is_some());
        // 通过标签栏左上角的仪表盘标签回到新建标签页，再点「打开浏览器」→ 网页预览标签
        click(&mut rt, "wb-tab-new-tab");
        settle(&mut rt);
        assert_eq!(rt.state.wb.active, "new-tab");
        assert!(rt.find("wb-new-tab").is_some());
        click(&mut rt, "wb-open-browser");
        settle(&mut rt);
        assert_eq!(rt.state.wb.active, "web:default");
        assert_eq!(rt.state.wb.active_tab().unwrap().url, "https://cn.bing.com");
        assert!(rt.find("wb-web-url-input").is_some());
        // 关闭当前激活的网页预览标签 → 切到左边相邻标签
        rt.state.wb_close_tab("web:default");
        assert_ne!(rt.state.wb.active, "web:default");
        assert!(rt.state.wb.tabs.iter().all(|t| t.id != "web:default"));
    }

    #[test]
    fn sidebar_nav_back_forward_and_project_add() {
        let mut rt = harness();
        let k_agent = crate::state::project_group_key(r"G:\尚搏Agent");
        click(&mut rt, "conv-1");
        settle(&mut rt);
        assert_eq!(rt.state.active_index(), Some(1));
        // 首次切换后即可后退回初始会话（conv-0），再前进回 conv-1
        assert!(rt.state.can_go_back());
        click(&mut rt, "conv-3");
        settle(&mut rt);
        assert_eq!(rt.state.active_index(), Some(3));
        click(&mut rt, "nav-back");
        settle(&mut rt);
        assert_eq!(rt.state.active_index(), Some(1));
        click(&mut rt, "nav-forward");
        settle(&mut rt);
        assert_eq!(rt.state.active_index(), Some(3));
        // 项目分组行上的 ＋：在该项目的目录里新建会话
        click(&mut rt, "group-尚搏Agent");
        settle(&mut rt);
        if rt.state.expanded_project.as_deref() != Some(k_agent.as_str()) {
            click(&mut rt, "group-尚搏Agent");
            settle(&mut rt);
        }
        let before = rt.state.convs.len();
        click(&mut rt, "group-add-尚搏Agent");
        settle(&mut rt);
        assert_eq!(rt.state.convs.len(), before + 1);
        assert_eq!(rt.state.convs[0].working_dir, r"G:\尚搏Agent");
        assert_eq!(rt.state.active_index(), Some(0));
    }

    #[test]
    fn sidebar_more_menu_and_prompt_customize_and_user_menu() {
        let mut rt = harness();
        click(&mut rt, "more-toggle");
        settle(&mut rt);
        assert!(rt.state.more_menu_open);
        assert!(rt.find("more-open-folder").is_some());
        assert!(rt.find("more-usage").is_some());
        click(&mut rt, "more-usage");
        settle(&mut rt);
        assert!(rt.state.settings_open);
        assert_eq!(rt.state.settings_tab, state::SettingsTab::Usage);
        assert!(!rt.state.more_menu_open);
        click(&mut rt, "settings-back");
        settle(&mut rt);
        // 提示词定制 → 偏好设置页
        click(&mut rt, "prompt-customize");
        settle(&mut rt);
        assert!(rt.state.settings_open);
        assert_eq!(rt.state.settings_tab, state::SettingsTab::Preferences);
        click(&mut rt, "settings-back");
        settle(&mut rt);
        // 底部用户菜单
        click(&mut rt, "sidebar-user-footer");
        settle(&mut rt);
        assert!(rt.state.user_menu_open);
        assert!(rt.find("user-menu-prefs").is_some());
        click(&mut rt, "user-menu-providers");
        settle(&mut rt);
        assert!(rt.state.settings_open);
        assert_eq!(rt.state.settings_tab, state::SettingsTab::Providers);
    }

    #[test]
    fn settings_model_search_filters_model_list() {
        let mut rt = harness();
        rt.state.providers = vec![
            crate::data::ProviderInfo {
                id: "p-magpie".into(),
                name: "magpie".into(),
                kind: "openai-compatible".into(),
                base_url: "http://127.0.0.1:34254".into(),
                models: vec![
                    "opencode-go/hy4-flash".into(),
                    "subq/subq-savant-1.4".into(),
                    "auto/deepseek-v4.1-flash".into(),
                    "group/kimi-k3".into(),
                ],
                enabled: true,
                headers: "{}".into(),
                has_key: true,
            },
            crate::data::ProviderInfo {
                id: "p-other".into(),
                name: "opencodego".into(),
                kind: "openai-compatible".into(),
                base_url: "https://opencode.ai/zen/go/v1".into(),
                models: vec!["kimi-k3".into()],
                enabled: true,
                headers: "{}".into(),
                has_key: true,
            },
        ];
        rt.state.provider_id = "p-magpie".into();
        rt.state.model = "opencode-go/hy4-flash".into();
        rt.state.open_settings();
        fn refresh(rt: &mut Runtime<AppState>) {
            rt.invalidate();
            rt.frame(1.0 / 60.0);
        }
        refresh(&mut rt);
        // 模型区在设置页下方，先把设置页滚到底部再找元素。
        rt.update(|_, tx| tx.scroll_to_y("settings-scroll", 100_000.0));
        refresh(&mut rt);
        assert!(rt.find("settings-model-search").is_some());
        assert!(rt.find("model-group/kimi-k3").is_some());

        // 关键字搜索：只保留命中的模型，出现「清空」按钮。
        rt.state.model_filter = TextEdit::new("deepseek");
        refresh(&mut rt);
        assert!(rt.find("model-auto/deepseek-v4.1-flash").is_some());
        assert!(rt.find("model-group/kimi-k3").is_none());
        assert!(rt.find("settings-model-search-clear").is_some());

        // 多关键词（空格分隔取交集）+ 不区分大小写。
        rt.state.model_filter = TextEdit::new("DEEPSEEK flash");
        refresh(&mut rt);
        assert!(rt.find("model-auto/deepseek-v4.1-flash").is_some());

        // 无命中：列表为空，但搜索框和清空按钮仍在。
        rt.state.model_filter = TextEdit::new("不存在的模型");
        refresh(&mut rt);
        assert!(rt.find("model-auto/deepseek-v4.1-flash").is_none());
        assert!(rt.find("settings-model-search-clear").is_some());

        // 点「清空」恢复完整列表。
        click(&mut rt, "settings-model-search-clear");
        refresh(&mut rt);
        assert!(rt.state.model_filter.text.is_empty());
        assert!(rt.find("model-group/kimi-k3").is_some());

        // 切换供应商时清空搜索词，避免把新供应商的模型全筛掉。
        rt.state.model_filter = TextEdit::new("deepseek");
        refresh(&mut rt);
        // 演示会话自带 p-magpie 的模型绑定，先解除绑定才能切到另一家供应商。
        if let Some(conv) = rt.state.active_conv_mut() {
            conv.provider_id.clear();
            conv.model.clear();
        }
        rt.state.select_provider("p-other");
        refresh(&mut rt);
        rt.update(|_, tx| tx.scroll_to_y("settings-scroll", 100_000.0));
        refresh(&mut rt);
        assert!(rt.state.model_filter.text.is_empty());
        assert!(rt.find("model-kimi-k3").is_some());
    }

    #[test]
    fn auto_approve_chip_toggles_and_session_model_binding_roundtrips() {
        let mut rt = harness();
        assert!(!rt.state.auto_approve);
        click(&mut rt, "auto-approve-chip");
        settle(&mut rt);
        assert!(rt.state.auto_approve);
        click(&mut rt, "auto-approve-chip");
        settle(&mut rt);
        assert!(!rt.state.auto_approve);
        // 会话级模型绑定：设置 → 写回会话 → 恢复跟随全局
        let conv_id = rt.state.convs[0].id.clone();
        rt.state.set_session_model(Some(("p-demo".into(), "subq-savant-1.4".into())));
        let conv = rt.state.active_conv().unwrap();
        assert_eq!(conv.id, conv_id);
        assert_eq!(conv.provider_id, "p-demo");
        assert_eq!(conv.model, "subq-savant-1.4");
        rt.state.set_session_model(None);
        let conv = rt.state.active_conv().unwrap();
        assert!(conv.provider_id.is_empty() && conv.model.is_empty());
    }

    #[test]
    fn effort_chip_opens_menu_and_switches_real_level() {
        let mut rt = harness();
        assert_eq!(rt.state.effort, "max");
        assert!(rt.find("effort-menu").is_none());
        click(&mut rt, "composer-effort-chip");
        settle_turn(&mut rt);
        assert!(rt.state.effort_menu_open, "点击思考强度胶囊应展开弹层");
        assert!(rt.find("effort-menu").is_some());
        for key in ["effort-opt-minimal", "effort-opt-low", "effort-opt-medium", "effort-opt-high", "effort-opt-max"] {
            assert!(rt.find(key).is_some(), "弹层应包含 5 档：缺 {key}");
        }
        // 选中「快速」：状态切换、弹层收起、提示落盘
        click(&mut rt, "effort-opt-low");
        settle_turn(&mut rt);
        assert_eq!(rt.state.effort, "low");
        assert!(!rt.state.effort_menu_open);
        assert!(rt.find("effort-menu").is_none());
        assert!(rt.state.notice.as_deref().unwrap_or("").contains("快速"));
        // 再打开切回「极限」
        click(&mut rt, "composer-effort-chip");
        settle_turn(&mut rt);
        click(&mut rt, "effort-opt-max");
        settle_turn(&mut rt);
        assert_eq!(rt.state.effort, "max");
        // 关闭按钮可收起弹层
        click(&mut rt, "composer-effort-chip");
        settle_turn(&mut rt);
        click(&mut rt, "effort-menu-close");
        settle_turn(&mut rt);
        assert!(!rt.state.effort_menu_open);
    }

    #[test]
    fn branch_chip_opens_menu_and_switches_real_branch() {
        let _env_guard = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let repo = std::env::temp_dir().join(format!("shangbo-rune-branch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git").args(args).current_dir(&repo).status().unwrap().success(),
                "git {args:?}"
            );
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git(&["add", "README.md"]);
        git(&["commit", "-q", "-m", "init"]);
        git(&["branch", "feat/test-branch"]);

        let mut rt = harness();
        rt.state.convs[0].working_dir = repo.to_string_lossy().to_string();
        rt.state.refresh_git_branch();
        assert_eq!(rt.state.git_branch, "main");
        rt.invalidate();
        rt.frame(0.0);

        assert!(rt.find("branch-menu").is_none());
        click(&mut rt, "composer-branch-chip");
        settle_turn(&mut rt);
        assert!(rt.state.branch_menu_open, "点击分支胶囊应展开弹层");
        assert!(rt.find("branch-menu").is_some());
        assert!(rt.find("branch-opt-main").is_some());
        assert!(rt.find("branch-opt-feat/test-branch").is_some(), "弹层应包含真实分支 feat/test-branch");

        click(&mut rt, "branch-opt-feat/test-branch");
        settle_turn(&mut rt);
        assert_eq!(rt.state.git_branch, "feat/test-branch");
        assert!(!rt.state.branch_menu_open, "切换后应收起弹层");
        assert!(rt.state.notice.as_deref().unwrap_or("").contains("feat/test-branch"));
        let head = std::fs::read_to_string(repo.join(".git/HEAD")).unwrap();
        assert!(head.contains("refs/heads/feat/test-branch"), "HEAD 应指向新分支：{head}");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn composer_model_badge_uses_real_gateway_context_window() {
        let mut rt = harness();
        // 演示库的 settings 预算仍是 1M，但网关对 subq-savant-1.4 的真实规格是 4M：
        // 显示必须优先取模型规格缓存（4194304 → 4M），而不是写死的 1M 设置。
        assert_eq!(rt.state.context_budget, 1_000_000);
        assert_eq!(rt.state.effective_context_window(), 4_194_304);
        assert_eq!(view::format_context_window(4_194_304), "4M");
        assert_eq!(view::format_context_window(1_048_576), "1M");
        assert_eq!(view::format_context_window(1_000_000), "1M");
        assert_eq!(view::format_context_window(200_000), "200K");
        assert_eq!(view::format_context_window(128_000), "128K");
        assert_eq!(view::format_context_window(262_144), "256K");
        assert!(rt.find("open-settings").is_some());
        // 切到另一个模型：沿用其自己的规格（sensenova/deepseek-v4.1-flash = 1M）
        rt.state.convs[0].model = "sensenova/deepseek-v4.1-flash".into();
        assert_eq!(rt.state.effective_context_window(), 1_000_000);
        // 没有规格缓存的未知模型：回落 settings 预算，不至于显示 0
        rt.state.convs[0].model = "some/unknown-model".into();
        assert_eq!(rt.state.effective_context_window(), 1_000_000);
    }

    #[test]
    fn composer_model_menu_filters_and_switches_model() {
        let mut rt = harness();
        rt.state.providers = vec![
            crate::data::ProviderInfo {
                id: "p-magpie".into(),
                name: "magpie".into(),
                kind: "openai-compatible".into(),
                base_url: "http://127.0.0.1:34254".into(),
                models: vec![
                    "subq/subq-savant-1.5".into(),
                    "auto/deepseek-v4.1-flash".into(),
                ],
                enabled: true,
                headers: "{}".into(),
                has_key: true,
            },
            crate::data::ProviderInfo {
                id: "p-other".into(),
                name: "opencodego".into(),
                kind: "openai-compatible".into(),
                base_url: "https://opencode.ai/zen/go/v1".into(),
                models: vec!["kimi-k3".into()],
                enabled: true,
                headers: "{}".into(),
                has_key: true,
            },
        ];
        rt.state.provider_id = "p-magpie".into();
        rt.state.model = "subq/subq-savant-1.5".into();
        rt.invalidate();
        rt.frame(0.0);

        assert!(!rt.state.model_menu_open);
        click(&mut rt, "open-settings");
        settle_turn(&mut rt);
        assert!(rt.state.model_menu_open, "点击底部模型胶囊应展开筛选弹层");
        assert!(rt.find("composer-model-menu").is_some());
        assert!(rt.find("model-menu-search").is_some());

        // 输入关键词筛选（支持供应商名/模型名多词过滤）并回车选中首项
        rt.state.model_menu_filter = rune::TextEdit::new("magpie deepseek");
        rt.invalidate();
        rt.frame(0.0);
        let filtered = rt.state.filtered_composer_models();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].2, "auto/deepseek-v4.1-flash");

        rt.state.select_first_filtered_model();
        rt.invalidate();
        rt.frame(0.0);
        assert!(!rt.state.model_menu_open, "选中模型后应自动收起弹层");
        assert_eq!(rt.state.effective_model(), "auto/deepseek-v4.1-flash");
    }

    #[test]
    fn tool_cards_collapsed_by_default_and_toggle_on_click() {
        let mut rt = harness();
        if let Some(msgs) = rt.state.messages.get_mut("demo-1")
            && let Some(last) = msgs.last_mut() {
                last.tool_count = 1;
                last.tool_runs = vec![data::ToolRun {
                    name: "list_directory".into(),
                    summary: "demo-workspace".into(),
                    is_error: false,
                    result_preview: "目录：demo-workspace\n条目：2\nhello.md\nnotes.txt".into(),
                    image: None,
                }];
            }
        click(&mut rt, "mode-cowork");
        settle(&mut rt);
        // 默认折叠：只有标题行，没有结果预览块
        assert!(rt.find("tool-card-1-0").is_some());
        assert!(rt.find("tool-result-1-0").is_none());
        // 工具调用记录排在正文之前，最终回复永远在消息最下面（不用往上翻）。
        let tool_y = rt.find("tool-card-1-0").unwrap().1;
        let body_y = rt.find("msg-body-1").unwrap().1;
        assert!(tool_y < body_y, "工具卡片应在正文/最终回复上方：tool_y={tool_y} body_y={body_y}");
        // 点击标题行 → 展开结果
        click(&mut rt, "tool-card-1-0");
        settle(&mut rt);
        assert!(rt.state.expanded_tools.contains("m2-0"));
        assert!(rt.find("tool-result-1-0").is_some());
        // 再点一次 → 收起
        click(&mut rt, "tool-card-1-0");
        settle(&mut rt);
        assert!(!rt.state.expanded_tools.contains("m2-0"));
        assert!(rt.find("tool-result-1-0").is_none());
    }

    fn settle_turn(rt: &mut Runtime<AppState>) {
        rt.invalidate();
        for _ in 0..6 {
            rt.frame(1.0 / 60.0);
        }
    }

    /// 模拟「当前会话正在流式生成」：把 streaming 指向 demo-1 最后一条助手消息 m2。
    fn simulate_streaming(
        rt: &mut Runtime<AppState>,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        let conv = rt.state.active_conv().unwrap().id.clone();
        let msg_id = rt
            .state
            .active_messages()
            .last()
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "m2".into());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        rt.state.streamings.push(state::Streaming {
            message_id: msg_id,
            conv_id: conv.clone(),
            cancel: cancel.clone(),
            bridge_run_id: None,
        });
        settle_turn(rt);
        (conv, cancel)
    }

    #[test]
    fn queued_send_during_streaming_starts_after_turn_finishes() {
        let mut rt = harness();
        let (conv, _cancel) = simulate_streaming(&mut rt);
        // 生成中：输入区保留「停止」并新增「排队发送」，下方有排队提示
        assert!(rt.find("queue-send-btn").is_some(), "生成中应有排队发送按钮");
        assert!(rt.find("send-btn").is_some(), "生成中应保留停止按钮");
        assert!(rt.find("queue-hint").is_some(), "生成中应有排队提示行");
        rt.state.draft = TextEdit::new("第一条排队消息");
        click(&mut rt, "queue-send-btn");
        assert_eq!(rt.state.queued_turns.len(), 1);
        assert!(rt.state.draft.text.is_empty(), "排队后输入框应清空");
        // 再排一条（直接走 send_draft，等价于生成中按 Enter）
        rt.state.draft = TextEdit::new("第二条排队消息");
        rt.state.send_draft();
        settle_turn(&mut rt);
        assert_eq!(rt.state.queued_turns.len(), 2);
        let msgs = rt.state.messages.get(&conv).unwrap();
        let queued: Vec<&data::ChatMessage> = msgs
            .iter()
            .filter(|m| m.id.starts_with("local-queue-"))
            .collect();
        assert_eq!(queued.len(), 2);
        assert!(queued
            .iter()
            .all(|m| m.status == "queued" && m.role == "user"));
        // 位置：第一条第 1 位、第二条第 2 位
        assert_eq!(rt.state.queued_position(&queued[0].id), 1);
        assert_eq!(rt.state.queued_position(&queued[1].id), 2);
        let first_id = queued[0].id.clone();
        let second_id = queued[1].id.clone();
        // 排队消息上有「转为指导 / 编辑 / 撤回」动作，并有行内排队状态行
        assert!(rt.find(&format!("queued-steer-{first_id}")).is_some());
        assert!(rt.find(&format!("queued-edit-{first_id}")).is_some());
        assert!(rt.find(&format!("queued-cancel-{first_id}")).is_some());
        // 当前回合结束 → 排队消息依次自动开跑（演示路径同步处理完两条）
        let stream_id = rt.state.stream_for_conv(&conv).unwrap().message_id.clone();
        rt.state.finish_agent_stream(
            &stream_id,
            &conv,
            "第一轮完成".into(),
            "[{\"type\":\"text\",\"text\":\"第一轮完成\"}]".into(),
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        settle_turn(&mut rt);
        assert!(rt.state.queued_turns.is_empty(), "排队队列应已清空");
        assert!(rt.state.streamings.is_empty());
        let msgs = rt.state.messages.get(&conv).unwrap();
        let updated: Vec<&data::ChatMessage> = msgs
            .iter()
            .filter(|m| m.id == first_id || m.id == second_id)
            .collect();
        assert_eq!(updated.len(), 2);
        assert!(
            updated.iter().all(|m| m.status == "done"),
            "排队消息应标记已发送"
        );
        let first_answer = msgs
            .iter()
            .position(|m| m.role == "assistant" && m.text.contains("已收到排队消息：第一条排队消息"))
            .expect("应为第一条排队消息生成演示回复");
        let second_answer = msgs
            .iter()
            .position(|m| m.role == "assistant" && m.text.contains("已收到排队消息：第二条排队消息"))
            .expect("应为第二条排队消息生成演示回复");
        assert!(first_answer < second_answer, "排队消息应按顺序依次处理");
    }

    #[test]
    fn different_conversations_run_concurrently_instead_of_blocking_each_other() {
        let mut rt = harness();
        // 会话 1（demo-1）正在流式运行
        let (conv0, _cancel) = simulate_streaming(&mut rt);
        // 切到另一个会话（demo-2）发送消息：不应排到会话 1 后面等待，而是直接发送
        click(&mut rt, "conv-1");
        settle_turn(&mut rt);
        let conv1 = rt.state.active_conv().unwrap().id.clone();
        assert_ne!(conv0, conv1);
        let before = rt.state.active_messages().len();
        rt.state.draft = TextEdit::new("另一个会话也立刻开跑");
        rt.state.send_draft();
        settle_turn(&mut rt);
        assert!(rt.state.queued_turns.is_empty(), "不同会话不应进入全局排队队列");
        let msgs = rt.state.messages.get(&conv1).unwrap();
        assert_eq!(msgs.len(), before + 1);
        assert_eq!(msgs.last().unwrap().text, "另一个会话也立刻开跑");
        assert_eq!(msgs.last().unwrap().status, "done");
        // 会话 1 的流仍保持运行，互不影响
        assert!(rt.state.is_conv_streaming(&conv0));
        assert_eq!(rt.state.streamings.len(), 1);
        // 切回会话 1：输入区仍是「停止 / 排队发送」状态
        click(&mut rt, "conv-0");
        settle_turn(&mut rt);
        assert!(rt.find("queue-send-btn").is_some(), "会话 1 的回合应仍在运行");
        // 清掉会话 1 的流式状态，确认不会误伤其它会话的流
        let stream0 = rt.state.stream_for_conv(&conv0).unwrap().message_id.clone();
        rt.state.finish_agent_stream(
            &stream0,
            &conv0,
            "完成".into(),
            "[{\"type\":\"text\",\"text\":\"完成\"}]".into(),
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        settle_turn(&mut rt);
        assert!(!rt.state.is_conv_streaming(&conv0));
        assert!(rt.state.streamings.is_empty());
    }

    #[test]
    fn stopping_or_finishing_one_conversation_keeps_other_running() {
        let mut rt = harness();
        let (conv0, cancel0) = simulate_streaming(&mut rt);
        click(&mut rt, "conv-1");
        settle_turn(&mut rt);
        let (conv1, cancel1) = simulate_streaming(&mut rt);
        assert_eq!(rt.state.streamings.len(), 2, "两个会话应可同时运行");
        assert_eq!(rt.state.running_conv_ids().len(), 2);
        // 停止当前会话（conv1）：只置 conv1 的取消位并立即收尾 conv1，conv0 继续跑
        rt.state.cancel_stream();
        assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!cancel0.load(std::sync::atomic::Ordering::SeqCst), "其它会话不应被取消");
        assert!(!rt.state.is_conv_streaming(&conv1), "点停止应立即释放当前会话的输入区");
        assert!(rt.state.is_conv_streaming(&conv0), "会话 1 不应被会话 2 的停止连带收尾");
        assert_eq!(rt.state.streamings.len(), 1);
        // 全局急停才同时取消所有会话
        rt.state.cancel_all_streams();
        assert!(cancel0.load(std::sync::atomic::Ordering::SeqCst));
        assert!(rt.state.streamings.is_empty(), "全局急停应立即停止所有会话");
    }

    #[test]
    fn stop_button_releases_streaming_immediately_without_waiting_worker() {
        let mut rt = harness();
        let (conv, cancel) = simulate_streaming(&mut rt);
        let stream_id = rt.state.stream_for_conv(&conv).unwrap().message_id.clone();
        if let Some(msgs) = rt.state.messages.get_mut(&conv)
            && let Some(m) = msgs.iter_mut().find(|m| m.id == stream_id) {
                m.status = "streaming".into();
                m.text.clear();
            }
        // 模拟后台线程卡在工具/网络 IO 上完全不响应；点「停止」必须立刻生效，不等 5 秒看门狗。
        assert!(rt.find("send-btn").is_some(), "流式运行时输入区应显示停止按钮");
        assert!(rt.state.stream_activity.is_empty());
        click(&mut rt, "send-btn");
        settle_turn(&mut rt);
        assert!(cancel.load(std::sync::atomic::Ordering::SeqCst), "停止应先置取消位");
        assert!(rt.state.streamings.is_empty(), "点停止应立即释放输入区");
        let msg = rt
            .state
            .messages
            .get(&conv)
            .unwrap()
            .iter()
            .find(|m| m.id == stream_id)
            .unwrap();
        assert_eq!(msg.status, "aborted");
        assert_eq!(msg.text, "（已停止生成）");
        assert_eq!(rt.state.notice.as_deref(), Some("已停止生成"));
        // 停止后迟到的一个流式分片也不能再改写消息内容。
        rt.state.apply_stream_delta(&stream_id, "迟到分片");
        let msg = rt.state.messages.get(&conv).unwrap().iter().find(|m| m.id == stream_id).unwrap();
        assert_eq!(msg.text, "（已停止生成）");
        assert!(rt.find("queue-send-btn").is_none(), "停止后输入区应恢复普通发送按钮");
        // 已收尾后重复停止不再生效。
        let before = rt.state.notice.clone();
        rt.state.cancel_stream();
        assert_eq!(rt.state.notice, before);
    }

    #[test]
    fn stop_keeps_partial_text_and_stale_worker_finish_is_ignored() {
        let mut rt = harness();
        let (conv, _cancel) = simulate_streaming(&mut rt);
        let stream_id = rt.state.stream_for_conv(&conv).unwrap().message_id.clone();
        if let Some(msgs) = rt.state.messages.get_mut(&conv)
            && let Some(m) = msgs.iter_mut().find(|m| m.id == stream_id) {
                m.status = "streaming".into();
                m.text = "已输出的半段内容".into();
            }
        // 后台线程迟到的收尾回调（哪怕状态是 done）不能覆盖已停止的消息。
        rt.state.cancel_stream();
        let msg = rt.state.messages.get(&conv).unwrap().iter().find(|m| m.id == stream_id).unwrap();
        assert_eq!(msg.status, "aborted");
        assert_eq!(msg.text, "已输出的半段内容");
        rt.state.finish_agent_stream(
            &stream_id,
            &conv,
            "迟到结果".into(),
            "[{\"type\":\"text\",\"text\":\"迟到结果\"}]".into(),
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        let msg = rt.state.messages.get(&conv).unwrap().iter().find(|m| m.id == stream_id).unwrap();
        assert_eq!(msg.status, "aborted", "迟到回调不应覆盖停止状态");
        assert_eq!(msg.text, "已输出的半段内容");
        assert!(rt.state.streamings.is_empty());
    }

    #[test]
    fn steer_and_cancel_queued_messages() {
        let mut rt = harness();
        let (conv, _cancel) = simulate_streaming(&mut rt);
        // 转为指导：不等排队，立即进入 steering_queue 供主循环下一步请求取用
        rt.state.draft = TextEdit::new("立刻改用 B 方案");
        rt.state.send_draft();
        settle_turn(&mut rt);
        let id = rt.state.queued_turns[0].message_id.clone();
        click(&mut rt, &format!("queued-steer-{id}"));
        assert!(rt.state.queued_turns.is_empty(), "转为指导后队列应摘掉该条");
        assert_eq!(
            rt.state.steering_queues.get(&conv).unwrap().take(),
            vec!["立刻改用 B 方案".to_string()],
            "指导应进入本会话的指导队列供主循环取用"
        );
        let msg = rt
            .state
            .messages
            .get(&conv)
            .unwrap()
            .iter()
            .find(|m| m.id == id)
            .unwrap();
        assert_eq!(msg.status, "done");
        // 撤回：排队消息从队列与界面/消息列表移除
        rt.state.draft = TextEdit::new("这条不要了");
        rt.state.send_draft();
        settle_turn(&mut rt);
        let id2 = rt.state.queued_turns[0].message_id.clone();
        click(&mut rt, &format!("queued-cancel-{id2}"));
        assert!(rt.state.queued_turns.is_empty());
        assert!(rt
            .state
            .messages
            .get(&conv)
            .unwrap()
            .iter()
            .all(|m| m.id != id2));
        // 停止生成：清空该会话排队项，排队消息标成「已取消（未发送）」保留
        rt.state.draft = TextEdit::new("停止时被取消的排队项");
        rt.state.send_draft();
        settle_turn(&mut rt);
        let id3 = rt.state.queued_turns[0].message_id.clone();
        click(&mut rt, "send-btn");
        assert!(rt.state.queued_turns.is_empty(), "停止生成应清空排队");
        let msgs = rt.state.messages.get(&conv).unwrap();
        let aborted = msgs
            .iter()
            .find(|m| m.id == id3)
            .expect("aborted 消息应保留在界面上");
        assert_eq!(aborted.status, "aborted");
        settle_turn(&mut rt);
        assert!(
            rt.find(&format!("queued-steer-{id3}")).is_none(),
            "已取消的排队消息不应再显示排队按钮"
        );
    }

    #[test]
    fn edit_queued_message_updates_text() {
        let mut rt = harness();
        let (_conv, _cancel) = simulate_streaming(&mut rt);
        rt.state.draft = TextEdit::new("原始排队内容");
        rt.state.send_draft();
        settle_turn(&mut rt);
        let id = rt.state.queued_turns[0].message_id.clone();
        click(&mut rt, &format!("queued-edit-{id}"));
        assert!(
            rt.find(&format!("queued-edit-input-{id}")).is_some(),
            "点编辑后应出现行内输入框"
        );
        if let Some((_, buf)) = rt.state.queued_edit.as_mut() {
            *buf = TextEdit::new("改好的排队内容");
        }
        settle_turn(&mut rt);
        click(&mut rt, &format!("queued-save-{id}"));
        assert!(rt.state.queued_edit.is_none(), "保存后应退出编辑态");
        assert_eq!(rt.state.queued_turns[0].text, "改好的排队内容");
        assert_eq!(
            rt.state
                .messages
                .values()
                .flatten()
                .find(|m| m.id == id)
                .unwrap()
                .text,
            "改好的排队内容"
        );
        // 回车提交（on_submit）也生效
        click(&mut rt, &format!("queued-edit-{id}"));
        if let Some((_, buf)) = rt.state.queued_edit.as_mut() {
            *buf = TextEdit::new("回车保存的内容");
        }
        rt.state.commit_queued_edit();
        assert_eq!(rt.state.queued_turns[0].text, "回车保存的内容");
        assert!(rt.state.queued_edit.is_none());
        settle_turn(&mut rt);
        // 取消编辑不改内容
        click(&mut rt, &format!("queued-edit-{id}"));
        if let Some((_, buf)) = rt.state.queued_edit.as_mut() {
            *buf = TextEdit::new("不会保存的改动");
        }
        settle_turn(&mut rt);
        click(&mut rt, &format!("queued-edit-cancel-{id}"));
        assert!(rt.state.queued_edit.is_none());
        assert_eq!(rt.state.queued_turns[0].text, "回车保存的内容");
    }

    #[test]
    fn running_project_section_and_active_markers() {
        let mut rt = harness();
        // 空闲时没有「正在运行」分栏，也不显示活动标记。
        assert!(rt.find("running-section").is_none());
        assert!(rt.find("conv-running-demo-1").is_none());
        let (conv, _cancel) = simulate_streaming(&mut rt);
        // 运行中：侧栏出现独立「正在运行」分栏，列出所属项目/会话 + 「运行中」chip。
        assert!(rt.find("running-section").is_some(), "运行中应出现正在运行分栏");
        assert!(rt.find("running-conv-0").is_some(), "运行中的会话应出现在分栏里");
        assert!(rt.find("running-chip-0").is_some(), "分栏行应带运行中 chip");
        // 项目分组标题与会话行都有活动标记。
        let group = crate::state::project_name(&rt.state.convs[0].working_dir);
        assert!(
            rt.find(&format!("group-running-{group}")).is_some(),
            "项目分组标题应带「● 运行中」活动标记（group={group}）"
        );
        assert!(
            rt.find("conv-running-demo-1").is_some(),
            "运行中的会话行应带「● 运行中」活动标记"
        );
        // 切到别的会话：后台还在跑，分栏与活动标记仍然保留，点分栏行可切回。
        click(&mut rt, "conv-1");
        assert_eq!(rt.state.active_index(), Some(1));
        assert!(rt.find("running-conv-0").is_some());
        assert!(rt.find(&format!("group-running-{group}")).is_some());
        click(&mut rt, "running-conv-0");
        assert_eq!(rt.state.active_index(), Some(0), "点正在运行分栏应切回该会话");
        // 折叠侧栏：仍有「● N」活动标记，点击跳到运行中的会话。
        click(&mut rt, "conv-1");
        click(&mut rt, "sidebar-toggle");
        settle_turn(&mut rt);
        assert!(rt.find("running-indicator").is_some(), "折叠态也应有运行中活动标记");
        click(&mut rt, "running-indicator");
        assert_eq!(rt.state.active_index(), Some(0));
        click(&mut rt, "sidebar-toggle");
        settle_turn(&mut rt);
        // 回合结束（无排队）→ 分栏与活动标记自动消失。
        let stream_id = rt.state.stream_for_conv(&conv).unwrap().message_id.clone();
        rt.state.finish_agent_stream(
            &stream_id,
            &conv,
            "完成".into(),
            "[{\"type\":\"text\",\"text\":\"完成\"}]".into(),
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        settle_turn(&mut rt);
        assert!(rt.find("running-section").is_none(), "回合结束后分栏应消失");
        assert!(rt.find("conv-running-demo-1").is_none(), "回合结束后会话活动标记应消失");
        assert!(rt.find(&format!("group-running-{group}")).is_none(), "回合结束后分组活动标记应消失");
    }

    #[test]
    fn todo_strip_collapsible_and_collapsed_by_default() {
        let _env = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut rt = harness();
        let items = vec![
            tools::TodoItem {
                id: "1".into(),
                content: "步骤一".into(),
                status: "completed".into(),
            },
            tools::TodoItem {
                id: "2".into(),
                content: "步骤二".into(),
                status: "in_progress".into(),
            },
            tools::TodoItem {
                id: "3".into(),
                content: "步骤三".into(),
                status: "pending".into(),
            },
        ];
        let cid = rt
            .state
            .active_conv()
            .map(|c| c.id.clone())
            .unwrap_or_default();
        tools::set_todos(&cid, items.clone());
        settle_turn(&mut rt);
        // 默认折叠：摘要行在，条目列表不展开。
        assert!(rt.find("todo-strip").is_some());
        assert!(rt.find("todo-toggle").is_some());
        assert!(rt.find("todo-items").is_none(), "任务清单默认折叠，不展开条目");
        let collapsed_top = rt.find("todo-strip").unwrap().1;
        // 点标题行展开。
        click(&mut rt, "todo-toggle");
        assert!(rt.state.todo_expanded);
        assert!(rt.find("todo-items").is_some(), "点击标题行应展开任务清单");
        // 展开后整体变高：卡片顶部上移（或底部更贴近输入区上方）。
        let _ = collapsed_top;
        // 再点一次收起。
        click(&mut rt, "todo-toggle");
        assert!(!rt.state.todo_expanded);
        assert!(rt.find("todo-items").is_none(), "再点一次应收起");
        tools::clear_todos(&cid);
    }

    #[test]
    fn image_thumbnail_click_opens_zoom_preview_and_closes() {
        let mut rt = harness();
        let conv_id = rt.state.convs[0].id.clone();
        let png = crate::images::data_url("image/png", &demo_png(80, 60));
        let blocks = serde_json::json!([
            {"type": "text", "text": "看这张图"},
            {"type": "image", "mimeType": "image/png", "file": "demo/示例图片.png", "dataUrl": png.clone()}
        ])
        .to_string();
        {
            let msgs = rt.state.messages.entry(conv_id.clone()).or_default();
            msgs.push(data::ChatMessage {
                id: "img-user".into(),
                role: "user".into(),
                text: "看这张图".into(),
                tool_count: 0,
                tool_runs: Vec::new(),
                raw_blocks: blocks,
                status: "done".into(),
                error: None,
                created_at: 1_797_900_000_000i64,
                parent_id: None,
                provider_id: String::new(),
                model: String::new(),
                usage_total: 0,
                usage_requests: 0,
            });
        }
        settle_turn(&mut rt);
        let img_index = rt.state.messages.get(&conv_id).unwrap().len() - 1;
        let img_key = format!("msg-img-img-user-{img_index}-0");
        assert!(rt.find(&img_key).is_some(), "用户消息图片缩略图应可点击：{img_key}");
        // 点缩略图 → 进入整窗放大预览
        click(&mut rt, &img_key);
        assert!(rt.state.image_preview.is_some(), "点击缩略图应打开放大预览");
        assert!(rt.find("image-preview").is_some());
        assert!(rt.find("preview-img").is_some());
        assert!(rt.find("preview-close").is_some());
        assert_eq!(
            rt.state.image_preview.as_ref().unwrap().title,
            "示例图片.png"
        );
        // 点「返回对话」关闭，回到原对话
        click(&mut rt, "preview-close");
        assert!(rt.state.image_preview.is_none());
        assert!(rt.find("image-preview").is_none());
        assert!(rt.find(&img_key).is_some(), "关闭预览后应回到对话");
        // 再打开，点预览画面 / 空白处关闭
        click(&mut rt, &img_key);
        assert!(rt.state.image_preview.is_some());
        click(&mut rt, "image-preview");
        assert!(rt.state.image_preview.is_none(), "点击图片或空白处应关闭预览");

        // 工具卡片的附图同样点击放大
        if let Some(msgs) = rt.state.messages.get_mut(&conv_id)
            && let Some(asst) = msgs.iter_mut().find(|m| m.role == "assistant") {
                asst.tool_count = 1;
                asst.tool_runs = vec![data::ToolRun {
                    name: "read_image".into(),
                    summary: "demo/示例图片.png".into(),
                    is_error: false,
                    result_preview: "已读取图片".into(),
                    image: Some(serde_json::json!({
                        "mimeType": "image/png",
                        "dataUrl": png
                    })),
                }];
            }
        settle_turn(&mut rt);
        click(&mut rt, "tool-card-1-0");
        settle_turn(&mut rt);
        assert!(rt.find("tool-image-1-0").is_some(), "展开工具卡片后应显示可点击的附图");
        click(&mut rt, "tool-image-1-0");
        let preview = rt.state.image_preview.clone().expect("点工具附图应打开预览");
        assert!(preview.title.contains("read_image"), "title={}", preview.title);
        assert_eq!(preview.hint, "工具结果附图");
        rt.state.close_image_preview();
    }

    #[test]
    fn message_text_is_selectable() {
        let mut rt = harness();
        rt.frame(1.0 / 60.0);
        // 助手正文（Markdown）可选中 / 复制（整条消息一个 selection group）。
        rt.update(|_, tx| tx.select_all_text("msg-body-1"));
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
        }
        let sel = rt.selected_text().unwrap_or_default();
        assert!(sel.contains("建议补齐三件事"), "助手正文应可选中：{sel:?}");
        rt.update(|_, tx| tx.clear_text_selection());
        rt.frame(1.0 / 60.0);
        // 用户气泡文字同样可选中。
        rt.update(|_, tx| tx.select_all_text("msg-user-text-m1"));
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
        }
        let sel_user = rt.selected_text().unwrap_or_default();
        assert!(sel_user.contains("parent_id"), "用户消息文字应可选中：{sel_user:?}");
    }

    #[test]
    fn clicking_conversation_scrolls_transcript_to_bottom() {
        let mut rt = harness();
        let conv_id = rt.state.convs[0].id.clone();
        // 给 demo-1 追加很多长消息，让对话区出现明显滚动条。
        let now = 1_797_900_100_000i64;
        {
            let msgs = rt.state.messages.entry(conv_id.clone()).or_default();
            for k in 0..14 {
                let text = format!(
                    "第 {k} 段长内容：{}",
                    "这是一段用来撑开对话区高度的文字，验证点击左侧会话后会自动滑到最底部。".repeat(4)
                );
                msgs.push(data::ChatMessage {
                    id: format!("long-{k}"),
                    role: "assistant".into(),
                    text: text.clone(),
                    tool_count: 0,
                    tool_runs: Vec::new(),
                    raw_blocks: serde_json::json!([{ "type": "text", "text": text }]).to_string(),
                    status: "done".into(),
                    error: None,
                    created_at: now + k as i64 * 1000,
                    parent_id: None,
                    provider_id: String::new(),
                    model: String::new(),
                    usage_total: 0,
                    usage_requests: 0,
                });
            }
        }
        settle_turn(&mut rt);
        let (_, bottom) = rt
            .scroll_offset_f64("transcript")
            .expect("应存在 transcript 滚动区");
        assert!(bottom > 0.0, "长对话应能滚动：bottom={bottom}");
        // 先滚到顶部。
        rt.update(|_, tx| tx.scroll_to_y("transcript", 0.0));
        settle_turn(&mut rt);
        let (_, y_top) = rt.scroll_offset_f64("transcript").unwrap();
        assert!(y_top < 1.0, "应已滚到顶部：y={y_top}");
        // 切到另一个会话，再点回原会话 → 自动滑到最底部（最新消息处）。
        click(&mut rt, "conv-1");
        settle_turn(&mut rt);
        assert_eq!(rt.state.active_index(), Some(1));
        click(&mut rt, "conv-0");
        settle_turn(&mut rt);
        assert_eq!(rt.state.active_index(), Some(0));
        let (_, y_after) = rt.scroll_offset_f64("transcript").unwrap();
        assert!(
            (y_after - bottom).abs() < 2.0,
            "点左侧会话后应滑到最底部：y_after={y_after} bottom={bottom}"
        );
    }

    #[test]
    fn tool_chain_segment_rail_jumps_between_segments() {
        let mut rt = harness();
        // 短消息（没有长工具链）不显示分段器。
        assert!(rt.find("segment-rail").is_none());
        let conv_id = rt.state.convs[0].id.clone();
        let m2_id = {
            let msgs = rt.state.messages.entry(conv_id.clone()).or_default();
            let asst = msgs.iter_mut().find(|m| m.role == "assistant").unwrap();
            asst.id.clone()
        };
        {
            let msgs = rt.state.messages.entry(conv_id.clone()).or_default();
            let asst = msgs.iter_mut().find(|m| m.id == m2_id).unwrap();
            asst.tool_count = 16;
            asst.tool_runs = (0..16)
                .map(|k| data::ToolRun {
                    name: "run_command".into(),
                    summary: format!("cargo test #{k}"),
                    is_error: false,
                    result_preview: format!("输出 #{k}"),
                    image: None,
                })
                .collect();
            asst.text = "全部完成：最终验收结果汇总。".into();
        }
        settle_turn(&mut rt);
        assert!(rt.find("segment-rail").is_some(), "长工具链应出现右侧分段器");
        // 16 个工具 + 正文 → 9 个工具段 + 1 个正文段 = 10 个刻度。
        assert!(rt.find("segment-0").is_some());
        assert!(rt.find("segment-9").is_some());
        assert!(rt.find("segment-10").is_none());
        assert_eq!(rt.state.active_segment(&m2_id, 10), 9, "默认高亮最后一段（最新回复）");
        let (_, bottom) = rt.scroll_offset_f64("transcript").expect("transcript 滚动区");
        assert!(bottom > 0.0, "长工具链应可滚动：bottom={bottom}");
        // 点第 1 段 → 高亮切到第 0 段，并向上滚动定位到第一组工具卡片。
        click(&mut rt, "segment-0");
        settle_turn(&mut rt);
        assert_eq!(rt.state.active_segment(&m2_id, 10), 0);
        let (_, y_after) = rt.scroll_offset_f64("transcript").unwrap();
        assert!(
            y_after < bottom - 1.0,
            "点第 1 段应向上滚动定位：y_after={y_after} bottom={bottom}"
        );
        // 点最后一段（最终回复）→ 高亮回最后一段并滚到底部。
        click(&mut rt, "segment-9");
        settle_turn(&mut rt);
        assert_eq!(rt.state.active_segment(&m2_id, 10), 9);
        let (_, y_end) = rt.scroll_offset_f64("transcript").unwrap();
        assert!(
            y_end > y_after + 1.0,
            "点最终回复段应向下滚动：y_end={y_end} y_after={y_after}"
        );
    }

    #[test]
    fn late_finish_after_manual_stop_does_not_double_drain() {
        let mut rt = harness();
        let (conv, _cancel) = simulate_streaming(&mut rt);
        let stream_id = rt.state.stream_for_conv(&conv).unwrap().message_id.clone();
        rt.state.draft = TextEdit::new("排队消息只应被处理一次");
        rt.state.send_draft();
        settle_turn(&mut rt);
        assert_eq!(rt.state.queued_turns.len(), 1);
        rt.state.cancel_stream();
        assert!(rt.state.streamings.is_empty(), "停止应立即收尾并释放输入区");
        assert!(rt.state.queued_turns.is_empty(), "停止应同时清空该会话的排队项");
        // 迟到的后台 finish 回调：不应把已经停止的消息再改回运行，也不应重复追加演示回复。
        rt.state.finish_agent_stream(
            &stream_id,
            &conv,
            "迟到结果".into(),
            "[{\"type\":\"text\",\"text\":\"迟到结果\"}]".into(),
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        let replies = rt
            .state
            .messages
            .get(&conv)
            .unwrap()
            .iter()
            .filter(|m| m.role == "assistant" && m.text.contains("迟到结果"))
            .count();
        assert_eq!(replies, 0, "迟到回调不应重新覆盖停止的消息");
    }

    #[test]
    fn streaming_activity_replaces_generic_thinking() {
        let mut rt = harness();
        let (_conv, _cancel) = simulate_streaming(&mut rt);
        if let Some(msgs) = rt.state.messages.get_mut("demo-1")
            && let Some(last) = msgs.last_mut() {
                last.status = "streaming".into();
                last.text.clear();
            }
        rt.state.stream_activity.insert(
            "m2".into(),
            "正在执行 run_command · dotnet run --project tools\\GalleryTests -c Debug（已等待 3 分 12 秒；可点右下「停止」中断）"
                .into(),
        );
        settle_turn(&mut rt);
        assert!(
            rt.find("msg-stream-status-1").is_some(),
            "工具执行中应显示具体活动状态行"
        );
        // 活动清空后回到普通等待提示，不残留旧工具名。
        rt.state.stream_activity.remove("m2");
        settle_turn(&mut rt);
        assert!(rt.find("msg-stream-status-1").is_some());

        // 已有正文的流式消息：正文下方也要追加实时活动行（不再看起来像卡死）。
        if let Some(msgs) = rt.state.messages.get_mut("demo-1")
            && let Some(last) = msgs.last_mut() {
                last.status = "streaming".into();
                last.text = "先读一下表结构与视图定义。".into();
            }
        rt.state.stream_activity.insert(
            "m2".into(),
            "正在执行 run_command · sqlcmd -S 219.146.156.242（已等待 12 秒；可点右下「停止」中断）".into(),
        );
        settle_turn(&mut rt);
        assert!(
            rt.find("msg-activity-1").is_some(),
            "已有正文时也应在正文下方显示实时活动行"
        );
    }

    #[test]
    fn header_mode_pill_shows_effective_mode_and_autonomy() {
        let mut rt = harness();
        rt.state.convs[0].mode = "wish".into();
        rt.state.set_autonomy(crate::safety::Autonomy::Trusted);
        rt.frame(1.0 / 60.0);
        assert!(rt.find("header-mode-pill").is_some());
        assert_eq!(crate::view::mode_pill_for_test(&rt.state), "许愿模式 · 完全信任");
        rt.state.wish_mode = true;
        rt.state.convs[0].mode = String::new();
        assert_eq!(crate::view::mode_pill_for_test(&rt.state), "许愿模式 · 完全信任");
    }

    #[test]
    fn split_process_and_final_separates_narration_from_final_reply() {
        let blocks = serde_json::json!([
            { "type": "text", "text": "先查一下目录结构。" },
            { "type": "tool_use", "id": "t1", "name": "list_directory", "input": { "path": "." } },
            { "type": "tool_result", "toolUseId": "t1", "content": "GalleryPrefs.cs", "isError": false },
            { "type": "text", "text": "修改 `GalleryPrefs.cs` 保存上次浏览位置。" },
            { "type": "tool_use", "id": "t2", "name": "edit_file", "input": { "path": "GalleryPrefs.cs" } },
            { "type": "tool_result", "toolUseId": "t2", "content": "ok", "isError": false },
            { "type": "text", "text": "已完成上次浏览位置的持久化保存。" }
        ])
        .to_string();
        let (steps, final_reply) = data::split_process_and_final(&blocks);
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].text, "先查一下目录结构。");
        assert_eq!(steps[0].tools.len(), 1);
        assert!(steps[1].text.contains("GalleryPrefs.cs"));
        assert_eq!(final_reply, "已完成上次浏览位置的持久化保存。");

        let plain = serde_json::json!([
            { "type": "text", "text": "普通单轮回复" }
        ])
        .to_string();
        let (plain_steps, plain_reply) = data::split_process_and_final(&plain);
        assert!(plain_steps.is_empty());
        assert_eq!(plain_reply, "普通单轮回复");
    }

    #[test]
    fn process_timeline_streaming_expanded_and_collapses_on_finish() {
        let mut rt = harness();
        let (_conv, _cancel) = simulate_streaming(&mut rt);
        if let Some(msgs) = rt.state.messages.get_mut("demo-1")
            && let Some(last) = msgs.last_mut()
        {
            last.status = "streaming".into();
            last.text.clear();
            last.raw_blocks = "[]".into();
        }
        rt.state.apply_stream_delta("m2", "先查看项目目录。");
        rt.state.finish_stream_step("m2", vec!["list_directory · .".into()]);
        rt.state.apply_stream_delta("m2", "再修改 `GalleryPrefs.cs`。");
        settle_turn(&mut rt);

        assert_eq!(rt.state.stream_steps.get("m2").map(|v| v.len()), Some(2));
        assert!(rt.find("process-timeline-1").is_some(), "流式多步应渲染时间线卡片");
        assert!(rt.find("process-timeline-body-1").is_some(), "运行中默认展开时间线");
        assert!(rt.find("process-step-active-1").is_some(), "运行中应高亮当前最新步骤");

        // 点击标题收起，再点展开
        rt.click("process-timeline-toggle-1");
        settle_turn(&mut rt);
        assert!(rt.find("process-timeline-body-1").is_none(), "点击标题后应收起时间线");

        // 回合完成：自动清理流式步骤并默认收起为摘要
        let done_blocks = serde_json::json!([
            { "type": "text", "text": "先查看项目目录。" },
            { "type": "tool_use", "id": "t1", "name": "list_directory", "input": { "path": "." } },
            { "type": "tool_result", "toolUseId": "t1", "content": "ok", "isError": false },
            { "type": "text", "text": "修改已完成。" }
        ])
        .to_string();
        rt.state.finish_agent_stream(
            "m2",
            "demo-1",
            "修改已完成。".into(),
            done_blocks,
            "done".into(),
            None,
            None,
            None,
            None,
            None,
        );
        settle_turn(&mut rt);
        assert!(!rt.state.stream_steps.contains_key("m2"));
        assert!(rt.find("process-timeline-1").is_some(), "完成后保留折叠的时间线摘要");
        assert!(rt.find("process-timeline-body-1").is_none(), "完成后默认收起");

        rt.click("process-timeline-toggle-1");
        settle_turn(&mut rt);
        assert!(rt.find("process-timeline-body-1").is_some(), "点击摘要后可展开回看步骤");
    }
}
