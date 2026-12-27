//! Rune 端应用状态：不经过 IPC/preload，事件处理器直接修改 `&mut AppState`。
//!
//! 第二阶段能力：真实 Provider 流式对话（OpenAI 兼容 / Anthropic / Responses）、
//! SQLite 写库（会话 / 消息 / active leaf / 设置 / 模型选择）、取消生成、设置页数据。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rune::{AppHandle, Pixels, TextEdit};
use serde_json::Value;

use crate::agent;
use crate::bridge;
use crate::data::{self, ChatMessage, Conversation, ProviderInfo};
use crate::llm::{AgentMessage, ApiToolCall};
use crate::model_router::{self, ClassifyOptions, RouteModel, RoutingSettings};
use crate::safety::{Autonomy, Tier, Verdict};
use crate::update::{UpdateCheckResult, UpdateInfo};
use crate::workbench::Workbench;
use crate::{secrets, tools};

pub struct BridgeQueuedRun {
    pub run_id: String,
    pub session_id: String,
    pub prompt: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub mode_override: Option<String>,
}

pub struct Streaming {
    pub message_id: String,
    /// 正在流式输出的助手消息所属会话（排队消息转为指导 / 停止生成清队列时用来判断归属）。
    pub conv_id: String,
    pub cancel: Arc<AtomicBool>,
    pub bridge_run_id: Option<String>,
}

/// 运行中排队等待发送的用户消息（当前回合结束后按顺序自动开跑；可转为「指导」立即注入当前回合）。
#[derive(Clone)]
pub struct QueuedTurn {
    pub conv_id: String,
    pub message_id: String,
    pub text: String,
}

/// 等待人工审批的共享门闩（后台线程 wait，UI 线程 resolve）。
#[derive(Clone)]
pub struct ApprovalGate {
    decision: Arc<(Mutex<Option<bool>>, Condvar)>,
}

impl ApprovalGate {
    pub fn new() -> Self {
        Self {
            decision: Arc::new((Mutex::new(None), Condvar::new())),
        }
    }

    pub fn resolve(&self, allow: bool) {
        let (lock, cv) = &*self.decision;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(allow);
        cv.notify_all();
    }
}

/// 一条等待用户「允许 / 拒绝」的工具调用。
pub struct PendingApproval {
    /// 审批项唯一 id（同一会话/多会话并行时区分卡片与回调）。
    pub id: String,
    /// 发起审批的会话 id（卡片只在对应会话显示，停止该会话时一并取消）。
    pub conv_id: String,
    pub name: String,
    pub arguments: String,
    pub reason: String,
    pub gate: ApprovalGate,
}

/// 每日 Token 用量（图表用）：协同 / 代码 / 旧记录未分类。
#[derive(Clone, Default)]
pub struct DailyUsage {
    pub label: String,
    pub collab: i64,
    pub code: i64,
    pub other: i64,
}

/// Token 用量统计（来自 messages.usage / usage_mode / tool_use_count）。
#[derive(Clone, Default)]
pub struct UsageStats {
    pub days: i64,
    pub total_in: i64,
    pub total_out: i64,
    pub calls: i64,
    pub collab: i64,
    pub code: i64,
    pub other: i64,
    pub uncategorized: i64,
    pub zero_input: i64,
    pub daily: Vec<DailyUsage>,
}

/// 待发送的图片附件（内存中持有原始字节，发送时才落盘）。
#[derive(Clone)]
pub struct PendingImage {
    pub pill_id: String,
    pub name: String,
    pub mime: String,
    pub data: Vec<u8>,
    pub preview: Option<Pixels>,
}

/// 设置页分页（替代魔数 0..=6）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsTab {
    General,
    Automation,
    Remote,
    About,
    Preferences,
    Usage,
    Providers,
}

impl SettingsTab {
    pub fn from_index(idx: usize) -> Self {
        match idx {
            0 => Self::General,
            1 => Self::Automation,
            2 => Self::Remote,
            3 => Self::About,
            4 => Self::Preferences,
            5 => Self::Usage,
            _ => Self::Providers,
        }
    }
}

pub type ImageBlocksCache = Mutex<HashMap<String, (usize, u64, Vec<serde_json::Value>)>>;

pub struct AppState {
    pub convs: Vec<Conversation>,
    pub total_convs: usize,
    /// 当前选中的会话 ID（替代易漂移的 `active: usize` 下标）。
    pub active_conv_id: Option<String>,
    pub messages: HashMap<String, Vec<ChatMessage>>,
    /// 当前会话助手消息的分支导航信息（同一用户父节点下的多个回复）。
    pub branches: HashMap<String, data::BranchInfo>,
    pub draft: TextEdit,
    /// 随下一条消息发送的图片（最多 4 张）。
    pub pending_images: Vec<PendingImage>,
    pub query: TextEdit,
    /// 侧栏当前展开的项目分组（手风琴：同一时刻只展开一个；None = 全部折叠）。
    pub expanded_project: Option<String>,
    /// 侧栏每个项目默认展示的会话条数（settings `ui.projectPreviewCount`，默认 10）。
    pub project_preview_count: usize,
    /// 各项目点击「显示更多」追加的批次（每批 = project_preview_count 条，进程内记忆）。
    pub project_extra: HashMap<String, usize>,
    pub dark: bool,
    pub sidebar_collapsed: bool,
    pub notice: Option<String>,
    /// 数据来源说明（SQLite / 内置示例数据）。
    pub source: String,
    pub providers: Vec<ProviderInfo>,
    pub provider_id: String,
    pub model: String,
    pub settings_open: bool,
    /// 正在运行的回合列表（按会话各自独立，可同时多个会话并行；同一会话同一时刻最多一个）。
    pub streamings: Vec<Streaming>,
    /// 等待人工确认的工具调用（多会话并行时可能同时存在多条）。
    pub pending_approvals: Vec<PendingApproval>,
    pub file_view_open: bool,
    /// 右侧「工作台」侧边栏是否打开 / 是否折叠成 40px 细条（对齐 Electron viewer.open / collapsed）。
    pub workbench_open: bool,
    pub workbench_collapsed: bool,
    /// 右侧多标签工作台（标签页 / 工作空间 / Git 变更 / 终端 / 网页预览 / 文件预览）。
    pub wb: Workbench,
    /// 侧栏「更多」下拉菜单与底部用户菜单的展开状态。
    pub more_menu_open: bool,
    pub user_menu_open: bool,
    /// 顶栏「会话级模型绑定」下拉是否展开。
    pub session_model_menu_open: bool,
    /// 侧栏会话导航历史（返回 / 前进），存会话 id 以防新建会话后下标漂移。
    pub nav_history: Vec<String>,
    pub nav_pos: usize,
    // ---- 「变更 / 回滚」页：工作区 Git 变更快照与安全回滚（对齐 Electron GitDiffDrawer）----
    pub git_diff: crate::git_diff::WorkspaceDiff,
    pub git_selected: HashSet<String>,
    pub git_include_untracked: bool,
    pub git_confirm_rollback: bool,
    pub git_rollback_result: Option<crate::git_diff::RollbackResult>,
    /// 是否已复制恢复命令（按钮文案反馈）。
    pub git_backup_copied: bool,
    /// 消息里已展开的工具卡片（key = `{message_id}-{run_index}`）；默认全部折叠，点击卡片标题展开结果。
    pub expanded_tools: HashSet<String>,
    pub file_view_files: Vec<String>,
    pub file_view_path: Option<String>,
    pub file_view_content: String,
    /// 执行自治等级（严格确认 / 智能自治 / 完全信任）。
    pub autonomy: Autonomy,
    /// settings `agent.safety.injectionLlm`：规则判 low 时是否再用 LLM 复核。
    pub injection_llm: bool,
    /// 设置页「扩展与连接状态」的文本快照。
    pub ext_info: String,
    /// 设置页当前分页。
    pub settings_tab: SettingsTab,
    /// 自动化与电脑控制开关（settings：agent.computerUse / agent.readOnly / agent.autonomous.enabled / agent.wish.autoVerify）。
    pub computer_use: bool,
    pub read_only: bool,
    pub autonomous_enabled: bool,
    pub wish_auto_verify: bool,
    /// 许愿模式设置输入框（Electron 同键：agent.wish.acceptance / agent.wish.verifyCommand /
    /// agent.wishMaxSteps / agent.wish.verifyRetries）。
    pub wish_acceptance: TextEdit,
    pub wish_verify_command: TextEdit,
    pub wish_max_steps: TextEdit,
    pub wish_verify_retries: TextEdit,
    /// 电脑控制「双通道自检」最近一次真实探测结果；None = 尚未自检。
    pub computer_probe: Option<ComputerProbe>,
    /// rune 全局快捷键注册错误（`take_shortcut_errors` 只能取一次，取后缓存到 state）。
    pub shortcut_errors_checked: bool,
    pub shortcut_error: Option<String>,
    pub remote_enabled: bool,
    /// 自主任务列表（autonomous_tasks）摘要行。
    pub automations: Vec<String>,
    /// 远程配对状态与设备列表摘要行。
    pub remote_details: Vec<String>,
    /// 用量与关于页摘要行。
    pub usage_lines: Vec<String>,
    /// 远程配对：最近一次生成的配对链接（含一次性配对码）。
    pub pairing_url: Option<String>,
    /// 软件更新：最近一次检查/下载的状态文本。
    pub update_status: String,
    /// 已暂存、校验通过且可「重启并安装」的更新版本号。
    pub update_ready: Option<String>,
    /// 已发现但尚未下载的新版本（app.update.autoDownload 关闭时由用户手动点下载）。
    pub update_available: Option<UpdateInfo>,
    /// 界面视图模式：cowork（协同模式）/ code（代码模式），对应 settings `ui.viewMode`。
    pub view_mode: String,
    /// 输入区「许愿模式」开关（会话级，进程内保存）。
    pub wish_mode: bool,
    /// 输入区「隔离分支」勾选状态（视觉状态）。
    pub isolate_branch: bool,
    /// 当前会话工作区的 git 分支（读 .git/HEAD）。
    pub git_branch: String,
    /// 输入区「分支选择」弹出面板是否展开。
    pub branch_menu_open: bool,
    /// 当前工作区真实本地分支列表（打开分支面板时实时读取 `git branch`）。
    pub git_branches: Vec<String>,
    /// 自动同意常规审批（settings `agent.autoApproveSoft`）。
    pub auto_approve: bool,
    /// 推理档位（settings `agent.effort`）：max→极限。
    pub effort: String,
    /// 输入区「思考强度」弹出面板是否展开。
    pub effort_menu_open: bool,
    /// 输入区「选择模型」可筛选弹出面板是否展开。
    pub model_menu_open: bool,
    /// 输入区「选择模型」弹出面板的搜索筛选词。
    pub model_menu_filter: TextEdit,
    /// 上下文窗口规格（settings `agent.contextBudgetTokens`，如 1000000 → 输入区模型胶囊显示 1M）；
    /// 仅在没有网关模型规格缓存时兜底。
    pub context_budget: i64,
    /// 网关 `/models` 返回的模型规格缓存：`providerId::model` → 上下文窗口 / 推理档位。
    pub model_meta: HashMap<String, crate::providers::ModelMeta>,
    /// 偏好设置页杂项开关（notifyCompletion / unlimitedSteps / modelRouting.* / actionClassifierLlm）。
    pub flags: HashMap<String, bool>,
    /// 难度路由三档模型配置（`providerId::model` 或纯模型名，留空跟随主模型）。
    pub routing_simple: TextEdit,
    pub routing_standard: TextEdit,
    pub routing_complex: TextEdit,
    /// Token 用量统计窗口（7 / 30 / 90 天）与统计结果。
    pub usage_range: i64,
    pub usage_stats: UsageStats,
    // ---- 模型与推理网关（供应商管理 / 详情 / Autopilot）----
    /// 详情页正在查看的供应商 id（None = 列表页）。
    pub provider_detail: Option<String>,
    /// 删除供应商的二次确认状态（Some(provider_id) 表示等待再次点击「确认删除」）。
    pub provider_delete_confirm: Option<String>,
    pub provider_filter: TextEdit,
    /// 设置页「常规」模型列表的搜索关键字（不区分大小写，多个词按空格分隔取交集）。
    pub model_filter: TextEdit,
    pub provider_banner: Option<String>,
    /// settings chat.hiddenModels 的缓存（`providerId::model` 集合）。
    pub provider_hidden: HashSet<String>,
    pub detail_name: TextEdit,
    pub detail_base_url: TextEdit,
    pub detail_kind: String,
    pub detail_only_selected: bool,
    pub detail_expanded: bool,
    pub detail_model_filter: TextEdit,
    pub detail_new_model: TextEdit,
    pub autopilot_endpoint: TextEdit,
    pub autopilot_model: TextEdit,
    pub autopilot_result: String,
    pub app_handle: Option<AppHandle<AppState>>,
    /// 18793 会话桥排队的待执行回合（GUI 正忙时排队，回合结束自动依次拉起）。
    pub bridge_queue: VecDeque<BridgeQueuedRun>,
    /// 运行中排队等待发送的用户回合（对齐 Electron runtime.queues）：当前回合结束后依次自动开跑。
    pub queued_turns: Vec<QueuedTurn>,
    /// 运行中「转为指导」的中途指导队列（按会话隔离，对齐 Electron runtime.steeringNotes）：
    /// 主循环每步请求前取走。
    pub steering_queues: HashMap<String, Arc<crate::agent::SteerQueue>>,
    /// 排队消息的行内编辑态：(message_id, 文本编辑缓冲区)。
    pub queued_edit: Option<(String, TextEdit)>,
    /// 队列变化瞬间防止输入回调越界的安全缓冲（永不 panic）。
    pub queued_edit_sink: TextEdit,
    /// 图片放大预览（点击消息里的图片缩略图 / 工具卡片附图后进入整屏预览）。
    pub image_preview: Option<ImagePreview>,
    /// 各流式消息当前的状态行（message_id → 「正在执行 …（已等待 …）」/「正在等待模型响应…」）。
    /// 多会话并行时各条消息显示自己的活动与已等待时长。
    pub stream_activity: HashMap<String, String>,
    /// 各流式消息按轮次切分的执行过程步骤（message_id → 步骤列表）；流式结束后清理并改由 raw_blocks 渲染。
    pub stream_steps: HashMap<String, Vec<crate::data::ProcessStep>>,
    /// 执行过程时间线卡片的手动展开/收起状态（message_id → bool）；
    /// 未记录时：流式运行中默认展开，完成后默认收起。
    pub process_expanded: HashMap<String, bool>,
    /// 消息分段器当前高亮的段（message_id → 段下标）；未记录时默认最后一段（最新）。
    pub segment_active: std::collections::HashMap<String, usize>,
    /// 任务清单（todo_strip）是否展开；默认折叠，只显示「任务清单 · N/M 完成」摘要行，点击展开/收起。
    pub todo_expanded: bool,
    /// 渲染层只读缓存：供应商列表与密钥存在状态（禁止在 view() 中每帧查 SQLite 或读 secrets.json）。
    pub provider_rows_cache: Vec<crate::providers::ProviderRow>,
    pub provider_key_status: HashMap<String, bool>,
    /// 渲染层只读缓存：工作台产物列表 `(conv_id, msg_count, total_raw_bytes, artifacts)`。
    pub artifacts_cache: Mutex<(String, usize, usize, Vec<crate::workbench::WbArtifact>)>,
    /// 渲染层只读缓存：消息图片块 `msg_id -> (raw_len, fnv_hash, blocks)`。
    pub image_blocks_cache: ImageBlocksCache,
    /// 后台图片解码或 WebView2 重置完成时自增，触发 UI 刷新。
    pub image_decode_rev: u64,
    /// 已从 SQLite 加载过消息的会话集合（启动仅加载首个活跃会话，切换时懒加载）。
    pub loaded_convs: HashSet<String>,
    /// 异步后台任务竞态版本号（切换会话或重复触发时丢弃过期的旧结果）。
    pub ext_info_gen: u64,
    pub computer_probe_gen: u64,
    pub file_view_gen: u64,
    pub git_diff_gen: u64,
    pub git_rollback_gen: u64,
    pub conv_load_gen: u64,
    /// 内置演示模式（不读写真实数据库、不调用模型）。
    pub demo: bool,
}

/// 图片放大预览内容：原始图片块（含 dataUrl 或落盘 file 引用）、标题与来源提示。
#[derive(Clone)]
pub struct ImagePreview {
    pub block: Value,
    pub title: String,
    pub hint: String,
}

/// 设置页「电脑控制 · 双通道自检」结果（真实探测，不伪装可用）。
#[derive(Clone, Default)]
pub struct ComputerProbe {
    /// 无障碍树通道：agent-desktop 二进制存在且 `version` 真实执行成功。
    pub agent_desktop_available: bool,
    pub agent_desktop_binary: Option<String>,
    pub agent_desktop_detail: Option<String>,
    pub agent_desktop_reason: Option<String>,
    /// 键鼠通道：Rune 原生 Win32（GetSystemMetrics / GetCursorPos 只读探测）。
    pub input_available: bool,
    pub input_detail: Option<String>,
    pub input_error: Option<String>,
    /// 全局急停：Ctrl+Alt+X 的真实注册态。
    pub emergency_label: String,
    pub emergency_registered: bool,
    pub emergency_note: Option<String>,
}

/// Token 用量聚合的一行输入（`messages` 里带 `usage` 的消息）。
pub(crate) struct UsageRow {
    pub usage: String,
    pub usage_mode: Option<String>,
    pub tool_count: i64,
    /// 消息创建时间的本地日期 `YYYY-MM-DD`。
    pub full_date: String,
}

/// 解析单条 `messages.usage` 的「整轮累计」拆分，返回 `(输入, 输出, 是否带累计拆分)`。
/// 与 Electron `getUsageStats` 完全一致：`totalPromptTokens` 与 `totalCompletionTokens`
/// 同时存在时优先用整轮累计（多步工具循环每步都会重发上下文）；两者都缺时才一起退回
/// 末次请求的 `promptTokens` + `completionTokens`，不混用两种口径。
pub(crate) fn usage_round_tokens(u: &serde_json::Value) -> (i64, i64, bool) {
    let num = |k: &str| -> Option<i64> {
        u.get(k)
            .filter(|v| v.is_number())
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
            .map(|n| n.max(0.0).round() as i64)
    };
    let last_p = num("promptTokens").unwrap_or(0);
    let last_c = num("completionTokens").unwrap_or(0);
    let has_split = matches!(u.get("totalPromptTokens"), Some(v) if v.is_number())
        && matches!(u.get("totalCompletionTokens"), Some(v) if v.is_number());
    if has_split {
        (
            num("totalPromptTokens").unwrap_or(0),
            num("totalCompletionTokens").unwrap_or(0),
            true,
        )
    } else {
        (last_p, last_c, false)
    }
}

/// 按 Electron `getUsageStats` 的规则聚合用量：`buckets` 是连续日期桶 `(YYYY-MM-DD, M/D)`，
/// 返回的 `daily` 与 `buckets` 一一对应（没有用量的日子为 0，不丢列）。
pub(crate) fn aggregate_usage(
    rows: &[UsageRow],
    buckets: &[(String, String)],
    days: i64,
) -> UsageStats {
    let mut st = UsageStats {
        days,
        ..Default::default()
    };
    let mut daily: Vec<DailyUsage> = buckets
        .iter()
        .map(|(_, label)| DailyUsage {
            label: label.clone(),
            collab: 0,
            code: 0,
            other: 0,
        })
        .collect();
    for row in rows {
        if row.usage.trim().is_empty() {
            continue;
        }
        let Ok(u) = serde_json::from_str::<serde_json::Value>(&row.usage) else {
            continue;
        };
        if !u.is_object() {
            continue;
        }
        let (p, c, _has_split) = usage_round_tokens(&u);
        let item_total = p + c;
        if p == 0 && c > 0 {
            st.zero_input += 1;
        }
        st.total_in += p;
        st.total_out += c;
        st.calls += row.tool_count.max(0);
        let bucket = buckets.iter().position(|(full, _)| full == &row.full_date);
        match row.usage_mode.as_deref() {
            Some("cowork") => {
                st.collab += item_total;
                if let Some(i) = bucket {
                    daily[i].collab += item_total;
                }
            }
            Some("code") => {
                st.code += item_total;
                if let Some(i) = bucket {
                    daily[i].code += item_total;
                }
            }
            _ => {
                st.other += item_total;
                st.uncategorized += 1;
                if let Some(i) = bucket {
                    daily[i].other += item_total;
                }
            }
        }
    }
    st.daily = daily;
    st
}

impl AppState {
    /// AppSpec 初始化入口：优先读真实数据库，失败时回退演示数据。
    pub fn load() -> Self {
        let mut state = Self::load_inner();
        // 开发 / 冒烟测试钩子：SHANGBO_OPEN_WEB=https://… 启动即打开工作台「网页预览」标签
        // （用于验证内嵌 WebView2 在真实窗口里能正常挂载；正常启动不设置该变量时无影响）。
        if let Ok(url) = std::env::var("SHANGBO_OPEN_WEB")
            && !url.trim().is_empty() {
                state.wb_open_web(url.trim());
            }
        state
    }

    fn load_inner() -> Self {
        if std::env::var("SHANGBO_DEMO").ok().as_deref() == Some("1") {
            return Self::from_snapshot(
                data::demo_snapshot(),
                "内置示例数据".to_string(),
                true,
            );
        }
        match data::load_snapshot() {
            Ok(snap) => {
                let mut state = Self::from_snapshot(
                    snap,
                    "SQLite · 可读写（shangbo-agent.db）".to_string(),
                    false,
                );
                state.isolate_branch = setting_bool("agent.worktree", false);
                state.project_preview_count = data::get_setting("ui.projectPreviewCount")
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .map(|n| n.clamp(1, 100))
                    .unwrap_or(10);
                // 启动即读取与主界面相关的设置（与 Electron 渲染层 bootstrap 一致），
                // 不依赖用户先打开设置页才发现真实值。
                state.view_mode = match data::get_setting("ui.viewMode").as_deref() {
                    Some(v) if v.trim() == "code" => "code".to_string(),
                    _ => "cowork".to_string(),
                };
                state.auto_approve = setting_bool("agent.autoApproveSoft", false);
                state.computer_use = setting_bool("agent.computerUse", true);
                state.read_only = setting_bool("agent.readOnly", false);
                state.autonomous_enabled = setting_bool("agent.autonomous.enabled", false);
                state.wish_auto_verify = setting_bool("agent.wish.autoVerify", true);
                state.injection_llm = setting_bool("agent.safety.injectionLlm", false);
                state.provider_hidden = crate::providers::hidden_models();
                for (k, d) in [
                    ("app.update.check", true),
                    ("app.update.autoDownload", true),
                    ("agent.notifyCompletion", true),
                    ("agent.unlimitedSteps", false),
                    ("agent.modelRouting.enabled", true),
                    ("agent.modelRouting.autoFlash", true),
                    ("agent.safety.actionClassifierLlm", false),
                ] {
                    state.flags.insert(k.to_string(), setting_bool(k, d));
                }
                state.flags.insert("agent.autoApproveSoft".into(), state.auto_approve);
                state.flags.insert("agent.safety.injectionLlm".into(), state.injection_llm);
                state.effort = data::get_setting("agent.effort").unwrap_or_else(|| "max".into());
                state.wish_mode = data::get_setting("agent.mode")
                    .map(|m| m.trim() == "wish")
                    .unwrap_or(false);
                state.refresh_git_branch();
                state.refresh_active_branch_info();
                eprintln!(
                    "[shangbo-rune] 已加载 {} 条会话 / {} 个 Provider（{}）",
                    state.convs.len(),
                    state.providers.len(),
                    state.source
                );
                let (failed, canceled) = crate::tasks::settle_orphans();
                if failed + canceled > 0 {
                    eprintln!(
                        "[shangbo-rune] 已收敛孤儿分身任务：failed={failed}, canceled={canceled}"
                    );
                }
                let orphan_runs = crate::autonomous::settle_orphan_runs();
                if orphan_runs > 0 {
                    eprintln!("[shangbo-rune] 已收敛中断的自主任务运行记录：{orphan_runs}");
                }
                state
            }
            Err(err) => {
                eprintln!("[shangbo-rune] 读取本地会话库失败，使用内置演示数据：{err}");
                Self::from_snapshot(
                    data::demo_snapshot(),
                    "内置示例数据".to_string(),
                    true,
                )
            }
        }
    }

    /// 内置演示数据（单元测试使用）。
    #[cfg(test)]
    pub fn demo() -> Self {
        Self::from_snapshot(data::demo_snapshot(), "内置示例数据".to_string(), true)
    }

    fn from_snapshot(snap: data::Snapshot, source: String, demo: bool) -> Self {
        let conversation_count = snap.conversations.len();
        let active_idx = snap
            .conversations
            .iter()
            .position(|c| {
                snap.messages
                    .get(&c.id)
                    .map(|m| !m.is_empty())
                    .unwrap_or(false)
            })
            .unwrap_or(0);
        let active_conv_id = snap.conversations.get(active_idx).map(|c| c.id.clone());
        let nav_history: Vec<String> = active_conv_id.clone().into_iter().collect();
        let total_convs = snap.total_conversations.max(conversation_count);
        let autonomy = Autonomy::from_setting(if snap.autonomy.is_empty() {
            "balanced"
        } else {
            snap.autonomy.as_str()
        });
        let expanded_project = snap
            .conversations
            .get(active_idx)
            .map(|c| project_group_key(&c.working_dir));
        let mut state = Self {
            convs: snap.conversations,
            total_convs,
            active_conv_id,
            messages: snap.messages,
            branches: HashMap::new(),
            draft: TextEdit::new(""),
            pending_images: Vec::new(),
            query: TextEdit::new(""),
            expanded_project,
            project_preview_count: 10,
            project_extra: HashMap::new(),
            dark: snap.dark,
            sidebar_collapsed: false,
            notice: None,
            source,
            providers: snap.providers,
            provider_id: snap.provider_id,
            model: snap.model,
            settings_open: false,
            streamings: Vec::new(),
            pending_approvals: Vec::new(),
            file_view_open: false,
            workbench_open: false,
            workbench_collapsed: false,
            wb: Workbench::default(),
            more_menu_open: false,
            user_menu_open: false,
            session_model_menu_open: false,
            nav_history,
            nav_pos: 0,
            git_diff: crate::git_diff::WorkspaceDiff::default(),
            git_selected: HashSet::new(),
            git_include_untracked: false,
            git_confirm_rollback: false,
            git_rollback_result: None,
            git_backup_copied: false,
            expanded_tools: HashSet::new(),
            file_view_files: Vec::new(),
            file_view_path: None,
            file_view_content: String::new(),
            autonomy,
            injection_llm: snap.injection_llm,
            ext_info: String::new(),
            settings_tab: SettingsTab::General,
            computer_use: true,
            read_only: false,
            autonomous_enabled: false,
            wish_auto_verify: true,
            wish_acceptance: TextEdit::new(""),
            wish_verify_command: TextEdit::new(""),
            wish_max_steps: TextEdit::new("120"),
            wish_verify_retries: TextEdit::new("2"),
            computer_probe: None,
            shortcut_errors_checked: false,
            shortcut_error: None,
            remote_enabled: false,
            automations: Vec::new(),
            remote_details: Vec::new(),
            usage_lines: Vec::new(),
            pairing_url: None,
            update_status: String::new(),
            update_ready: None,
            update_available: None,
            view_mode: "cowork".into(),
            wish_mode: false,
            isolate_branch: false,
            git_branch: String::new(),
            branch_menu_open: false,
            git_branches: Vec::new(),
            auto_approve: false,
            effort: "max".into(),
            effort_menu_open: false,
            model_menu_open: false,
            model_menu_filter: TextEdit::new(""),
            context_budget: if demo {
                1_000_000
            } else {
                data::get_setting("agent.contextBudgetTokens")
                    .and_then(|v| v.trim().parse::<i64>().ok())
                    .unwrap_or(128_000)
            },
            model_meta: if demo {
                // 演示 / 快照：与真实 Magpie 网关返回一致（subq-savant-1.4 = 4M）。
                crate::providers::demo_model_meta()
            } else {
                crate::providers::load_model_meta()
            },
            flags: HashMap::new(),
            routing_simple: TextEdit::new(""),
            routing_standard: TextEdit::new(""),
            routing_complex: TextEdit::new(""),
            usage_range: 30,
            usage_stats: UsageStats::default(),
            provider_detail: None,
            provider_delete_confirm: None,
            provider_filter: TextEdit::new(""),
            model_filter: TextEdit::new(""),
            provider_banner: None,
            provider_hidden: HashSet::new(),
            detail_name: TextEdit::new(""),
            detail_base_url: TextEdit::new(""),
            detail_kind: "openai-compatible".into(),
            detail_only_selected: false,
            detail_expanded: false,
            detail_model_filter: TextEdit::new(""),
            detail_new_model: TextEdit::new(""),
            autopilot_endpoint: TextEdit::new(""),
            autopilot_model: TextEdit::new(""),
            autopilot_result: String::new(),
            app_handle: None,
            bridge_queue: VecDeque::new(),
            queued_turns: Vec::new(),
            steering_queues: HashMap::new(),
            queued_edit: None,
            queued_edit_sink: TextEdit::new(""),
            image_preview: None,
            stream_activity: HashMap::new(),
            stream_steps: HashMap::new(),
            process_expanded: HashMap::new(),
            segment_active: std::collections::HashMap::new(),
            todo_expanded: false,
            provider_rows_cache: Vec::new(),
            provider_key_status: HashMap::new(),
            artifacts_cache: Mutex::new((String::new(), 0, 0, Vec::new())),
            image_blocks_cache: Mutex::new(HashMap::new()),
            image_decode_rev: 0,
            loaded_convs: HashSet::new(),
            ext_info_gen: 0,
            computer_probe_gen: 0,
            file_view_gen: 0,
            git_diff_gen: 0,
            git_rollback_gen: 0,
            conv_load_gen: 0,
            demo,
        };
        for cid in state.messages.keys() {
            state.loaded_convs.insert(cid.clone());
        }
        state.refresh_provider_cache();
        state
    }

    /// 安全返回排队编辑框的缓冲区引用，避免队列在编辑回调期间清空导致 panic。
    pub fn queued_edit_mut(&mut self) -> &mut TextEdit {
        if let Some((_, buf)) = self.queued_edit.as_mut() {
            buf
        } else {
            &mut self.queued_edit_sink
        }
    }

    pub fn active_index(&self) -> Option<usize> {
        self.active_conv_id
            .as_deref()
            .and_then(|id| self.convs.iter().position(|c| c.id == id))
    }

    pub fn active_conv(&self) -> Option<&Conversation> {
        self.active_index().and_then(|i| self.convs.get(i))
    }

    pub fn active_conv_mut(&mut self) -> Option<&mut Conversation> {
        let idx = self.active_index()?;
        self.convs.get_mut(idx)
    }

    pub fn active_messages(&self) -> &[ChatMessage] {
        self.active_conv()
            .and_then(|c| self.messages.get(&c.id))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// 某个会话当前正在运行的回合（同一会话同一时刻最多一个）。
    pub fn stream_for_conv(&self, conv_id: &str) -> Option<&Streaming> {
        self.streamings.iter().find(|s| s.conv_id == conv_id)
    }

    /// 某条助手消息对应的运行中回合。
    pub fn stream_for_message(&self, message_id: &str) -> Option<&Streaming> {
        self.streamings.iter().find(|s| s.message_id == message_id)
    }

    pub fn is_conv_streaming(&self, conv_id: &str) -> bool {
        self.streamings.iter().any(|s| s.conv_id == conv_id)
    }

    /// 当前会话实际生效的 Provider：会话级 provider_id → 模型所属 Provider → 全局设置。
    pub fn effective_provider(&self) -> Option<&ProviderInfo> {
        if let Some(c) = self.active_conv() {
            if !c.provider_id.is_empty()
                && let Some(p) = self.providers.iter().find(|p| p.id == c.provider_id) {
                    return Some(p);
                }
            if !c.model.is_empty()
                && let Some(p) = self
                    .providers
                    .iter()
                    .find(|p| p.enabled && p.models.iter().any(|m| m == &c.model))
                {
                    return Some(p);
                }
        }
        self.providers
            .iter()
            .find(|p| p.id == self.provider_id && p.enabled)
            .or_else(|| self.providers.iter().find(|p| p.enabled))
    }

    pub fn effective_provider_id(&self) -> String {
        self.effective_provider()
            .map(|p| p.id.clone())
            .unwrap_or_default()
    }

    pub fn effective_model(&self) -> String {
        let conv_model = self
            .active_conv()
            .map(|c| c.model.clone())
            .filter(|m| !m.is_empty());
        if let Some(m) = conv_model {
            return m;
        }
        if !self.model.is_empty() {
            return self.model.clone();
        }
        self.effective_provider()
            .and_then(|p| p.models.first().cloned())
            .unwrap_or_default()
    }

    pub fn select(&mut self, index: usize) {
        if index >= self.convs.len() {
            return;
        }
        let id = self.convs[index].id.clone();
        self.record_nav(&id);
        self.activate_index(index);
    }

    /// 激活某个会话下标（不记入导航历史；供 select / 前进后退共用）。
    fn activate_index(&mut self, index: usize) {
        if index < self.convs.len() {
            let conv_id = self.convs[index].id.clone();
            self.active_conv_id = Some(conv_id.clone());
            self.ensure_conv_messages_loaded(&conv_id);
            // 打开某个会话时自动展开它所在的项目分组（与 Electron 一致）。
            self.expanded_project = Some(project_group_key(&self.convs[index].working_dir));
            self.notice = None;
            self.settings_open = false;
            self.file_view_open = false;
            self.session_model_menu_open = false;
            self.effort_menu_open = false;
            self.model_menu_open = false;
            self.branch_menu_open = false;
            self.refresh_git_branch();
            self.refresh_active_branch_info();
            self.wb_on_conversation_change();
        }
    }

    /// 按需懒加载尚未读入内存的会话消息（真实窗口走后台线程 + 版本号防竞态，无句柄时同步加载）。
    pub fn ensure_conv_messages_loaded(&mut self, conv_id: &str) {
        if self.demo || self.loaded_convs.contains(conv_id) {
            return;
        }
        self.conv_load_gen = self.conv_load_gen.wrapping_add(1);
        let req_gen = self.conv_load_gen;
        let cid = conv_id.to_string();
        if let Some(handle) = self.app_handle.clone() {
            let cid_bg = cid.clone();
            let spawned = rune::task::spawn("conv-lazy-load", move || {
                let msgs = data::load_conversation_messages(&cid_bg);
                handle.update(move |s: &mut AppState, _| {
                    s.messages.insert(cid_bg.clone(), msgs);
                    s.loaded_convs.insert(cid_bg);
                    if s.conv_load_gen == req_gen {
                        s.refresh_active_branch_info();
                    }
                });
            });
            if spawned.is_err() {
                let msgs = data::load_conversation_messages(&cid);
                self.messages.insert(cid.clone(), msgs);
                self.loaded_convs.insert(cid);
            }
        } else {
            let msgs = data::load_conversation_messages(&cid);
            self.messages.insert(cid.clone(), msgs);
            self.loaded_convs.insert(cid);
        }
    }

    /// 渲染层只读缓存：按 `(len, fnv_hash)` 缓存消息图片块，消除每帧重复反序列化 JSON。
    pub fn cached_image_blocks(&self, msg_id: &str, raw_blocks: &str) -> Vec<serde_json::Value> {
        if !raw_blocks.contains("\"image\"") {
            return Vec::new();
        }
        let mut h: u64 = 0xcbf29ce484222325;
        for b in raw_blocks.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        let len = raw_blocks.len();
        if let Ok(guard) = self.image_blocks_cache.lock()
            && let Some((clen, chash, cached)) = guard.get(msg_id)
            && *clen == len
            && *chash == h
        {
            return cached.clone();
        }
        let parsed = crate::images::image_blocks(raw_blocks);
        if let Ok(mut guard) = self.image_blocks_cache.lock() {
            if guard.len() > 256 {
                guard.clear();
            }
            guard.insert(msg_id.to_string(), (len, h, parsed.clone()));
        }
        parsed
    }

    /// 刷新渲染层供应商与密钥状态缓存（供 view() 无阻塞直接读取）。
    pub fn refresh_provider_cache(&mut self) {
        if self.demo {
            self.provider_rows_cache = self
                .providers
                .iter()
                .map(|p| crate::providers::ProviderRow {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    kind: p.kind.clone(),
                    base_url: p.base_url.clone(),
                    models: p.models.clone(),
                    enabled: p.enabled,
                    headers: p.headers.clone(),
                })
                .collect();
            self.provider_key_status.clear();
            for p in &self.provider_rows_cache {
                self.provider_key_status.insert(p.id.clone(), true);
            }
            return;
        }
        let rows = crate::providers::list_rows();
        let mut key_map = HashMap::with_capacity(rows.len());
        for r in &rows {
            let has = r.kind == "local-cli" || crate::secrets::has_provider_key(&r.id);
            key_map.insert(r.id.clone(), has);
        }
        self.provider_rows_cache = rows;
        self.provider_key_status = key_map;
    }

    fn record_nav(&mut self, conv_id: &str) {
        if self.nav_history.get(self.nav_pos).map(String::as_str) == Some(conv_id) {
            return;
        }
        self.nav_history.truncate(self.nav_pos + 1);
        self.nav_history.push(conv_id.to_string());
        self.nav_pos = self.nav_history.len().saturating_sub(1);
    }

    pub fn can_go_back(&self) -> bool {
        self.nav_pos > 0
    }

    pub fn can_go_forward(&self) -> bool {
        self.nav_pos + 1 < self.nav_history.len()
    }

    /// 侧栏 `‹`：返回上一会话（按浏览历史）。
    pub fn go_back(&mut self) {
        if self.nav_pos == 0 {
            return;
        }
        self.nav_pos -= 1;
        let id = self.nav_history[self.nav_pos].clone();
        if let Some(i) = self.convs.iter().position(|c| c.id == id) {
            self.activate_index(i);
        }
    }

    /// 侧栏 `›`：前进到下一会话（按浏览历史）。
    pub fn go_forward(&mut self) {
        if self.nav_pos + 1 >= self.nav_history.len() {
            return;
        }
        self.nav_pos += 1;
        let id = self.nav_history[self.nav_pos].clone();
        if let Some(i) = self.convs.iter().position(|c| c.id == id) {
            self.activate_index(i);
        }
    }

    /// 折叠 / 展开侧栏项目分组：手风琴，展开它时自动收起其它分组，再点一次收起自身。
    pub fn toggle_project_collapse(&mut self, key: &str) {
        if self.expanded_project.as_deref() == Some(key) {
            self.expanded_project = None;
        } else {
            self.expanded_project = Some(key.to_string());
        }
    }

    /// 项目分组内再显示一批会话（每点一次「显示更多」追加 project_preview_count 条）。
    pub fn show_more_in_project(&mut self, key: &str) {
        *self.project_extra.entry(key.to_string()).or_insert(0) += 1;
    }

    /// 把某个项目分组的会话列表收回到默认条数。
    pub fn collapse_project_list(&mut self, key: &str) {
        self.project_extra.remove(key);
    }

    /// 设置每个项目默认展示的会话条数（10 / 20 / 30 / 50），写回 settings `ui.projectPreviewCount`。
    pub fn set_project_preview_count(&mut self, count: usize) {
        let count = count.clamp(1, 100);
        if !self.demo
            && let Err(e) = data::save_setting("ui.projectPreviewCount", &count.to_string()) {
                self.notice = Some(format!("保存设置失败：{e}"));
                return;
            }
        self.project_preview_count = count;
        self.project_extra.clear();
    }

    /// 重新读取当前会话的分支导航信息（同一 user 父节点下的 assistant 兄弟）。
    pub fn refresh_active_branch_info(&mut self) {
        self.branches.clear();
        if self.demo {
            return;
        }
        if let Some(conv) = self.active_conv() {
            self.branches = data::branch_info_map(&conv.id);
        }
    }

    pub fn toggle_theme(&mut self) {
        let next = !self.dark;
        if !self.demo
            && let Err(e) = data::save_setting("app.theme", if next { "dark" } else { "light" }) {
                self.notice = Some(format!("保存主题设置失败：{e}"));
                return;
            }
        self.dark = next;
    }

    pub fn toggle_sidebar(&mut self) {
        self.sidebar_collapsed = !self.sidebar_collapsed;
    }

}

#[path = "state/bridge.rs"]
mod bridge_api;
mod chat;
mod git;
mod providers;
mod queue;
mod settings;
mod streaming;
mod usage;
#[cfg(test)]
mod tests;

fn extract_run_tool_summaries(blocks: &[Value]) -> Vec<String> {
    blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        .map(|b| {
            let is_err = b.get("isError").and_then(Value::as_bool).unwrap_or(false);
            let content: String = b
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(200)
                .collect();
            format!("{}:{}", if is_err { "失败" } else { "完成" }, content)
        })
        .collect()
}

/// 秒数 → 人话等待时长（「45 秒」/「3 分 12 秒」）。
fn format_waited(secs: u64) -> String {
    if secs < 60 {
        format!("{secs} 秒")
    } else {
        format!("{} 分 {} 秒", secs / 60, secs % 60)
    }
}

/// 后台线程请求人工审批：把卡片推给 UI 后阻塞等待「允许 / 拒绝」或取消。
fn request_approval_blocking(
    handle: &AppHandle<AppState>,
    conv_id: &str,
    call: &ApiToolCall,
    args: &Value,
    verdict: &Verdict,
    cancel: &AtomicBool,
) -> Option<bool> {
    let gate = ApprovalGate::new();
    let approval_id = uuid::Uuid::new_v4().to_string();
    let pending = PendingApproval {
        id: approval_id.clone(),
        conv_id: conv_id.to_string(),
        name: call.name.clone(),
        arguments: tools::summarize_input(&call.name, args),
        reason: verdict.reason.clone(),
        gate: gate.clone(),
    };
    handle.update(move |s, _| {
        s.pending_approvals.push(pending);
    });
    let decision = {
        let (lock, cv) = &*gate.decision;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(v) = *guard {
                break Some(v);
            }
            if cancel.load(Ordering::SeqCst) {
                break None;
            }
            let (g, _) = cv
                .wait_timeout(guard, Duration::from_millis(100))
                .unwrap_or_else(|e| e.into_inner());
            guard = g;
        }
    };
    // 兜底清理：无论正常审批、取消还是断开，都不在界面上残留已失效的审批卡。
    let clean_id = approval_id;
    handle.update(move |s: &mut AppState, _| {
        s.pending_approvals.retain(|p| p.id != clean_id);
    });
    decision
}

fn read_git_branch(working_dir: &str) -> Option<String> {
    if working_dir.trim().is_empty() {
        return None;
    }
    let mut p = std::path::PathBuf::from(working_dir);
    for _ in 0..30 {
        let head = p.join(".git").join("HEAD");
        if let Ok(content) = std::fs::read_to_string(&head) {
            let t = content.trim();
            if let Some(r) = t.strip_prefix("ref: refs/heads/") {
                return Some(r.to_string());
            }
            return Some(t.chars().take(8).collect());
        }
        if !p.pop() {
            break;
        }
    }
    None
}

/// 历史消息裁剪预算（按协议消息条数计），以「组」为单位整组保留 / 丢弃：
/// 一组 = 一条用户消息，或一条助手消息连同它全部 tool 结果。
/// 旧实现把协议消息摊平后只留最后 24 条，再删掉开头的 Tool：上一轮只要工具调用 ≥ 24 次，
/// 整段历史（包括原始需求）会被挤光，用户发「继续」时模型只看到「继续」两个字，必然跑偏跑题。
const HISTORY_MAX_PROTOCOL_MESSAGES: usize = 24;
/// 至少保留最近 3 组：当前用户输入 + 上一轮用户需求 + 上一轮助手回复（含全部 tool 结果），
/// 即使上一轮工具调用很多、单组就超过上面的条数预算，也要整组留下。
const HISTORY_MIN_GROUPS: usize = 3;

/// 从 `raw_blocks` 提取完整消息正文（避免展示层 6000 字截断影响模型上下文与 Markdown 导出）。
pub(crate) fn full_message_text(m: &ChatMessage) -> String {
    if let Ok(Value::Array(blocks)) = serde_json::from_str::<Value>(&m.raw_blocks) {
        let mut full = String::new();
        for b in blocks {
            if b.get("type").and_then(Value::as_str) == Some("text")
                && let Some(t) = b.get("text").and_then(Value::as_str) {
                    if !full.is_empty() {
                        full.push_str("\n\n");
                    }
                    full.push_str(t);
                }
        }
        if !full.is_empty() {
            return full;
        }
    }
    m.text.clone()
}

/// 把历史消息还原成 Agent 协议消息（含 tool_use → assistant.tool_calls、tool_result → role=tool）。
pub(crate) fn build_history(msgs: &[ChatMessage]) -> Vec<AgentMessage> {
    let mut groups: Vec<Vec<AgentMessage>> = Vec::new();
    for m in msgs {
        let mut group: Vec<AgentMessage> = Vec::new();
        match m.role.as_str() {
            "user" => {
                // 被「停止生成」取消掉的排队消息（aborted）从未真正发给模型：不进历史。
                if m.status == "aborted" {
                    continue;
                }
                let full_text = full_message_text(m);
                let images: Vec<String> = crate::images::image_blocks(&m.raw_blocks)
                    .iter()
                    .filter_map(crate::images::block_data_url)
                    .collect();
                if !images.is_empty() {
                    group.push(AgentMessage::UserImages {
                        text: full_text,
                        images,
                    });
                } else if !full_text.trim().is_empty() {
                    group.push(AgentMessage::User(full_text));
                }
            }
            "assistant" => {
                let mut assistant_text = m.text.clone();
                let mut tool_calls: Vec<ApiToolCall> = Vec::new();
                let mut tool_results: Vec<(String, String, Option<String>, bool)> = Vec::new();
                if let Ok(Value::Array(blocks)) = serde_json::from_str::<Value>(&m.raw_blocks) {
                    assistant_text.clear();
                    for b in blocks {
                        match b.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(Value::as_str) {
                                    if !assistant_text.is_empty() {
                                        assistant_text.push_str("\n\n");
                                    }
                                    assistant_text.push_str(t);
                                }
                            }
                            Some("tool_use") => {
                                let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                                let name = b.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                                let input = b.get("input").cloned().unwrap_or(Value::Null);
                                let arguments = serde_json::to_string(&input).unwrap_or_else(|_| "{}".into());
                                if !id.is_empty() && !name.is_empty() {
                                    tool_calls.push(ApiToolCall { id, name, arguments });
                                }
                            }
                            Some("tool_result") => {
                                let id = b
                                    .get("toolUseId")
                                    .or_else(|| b.get("tool_use_id"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let content = b.get("content").and_then(Value::as_str).unwrap_or("");
                                let is_error = b
                                    .get("isError")
                                    .or_else(|| b.get("is_error"))
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                // 工具结果附图：优先内联 dataUrl；旧 Electron 记录只有 file（相对 images 目录）时按需水合。
                                let image = b
                                    .get("image")
                                    .and_then(crate::images::block_data_url);
                                if !id.is_empty() {
                                    tool_results.push((
                                        id,
                                        content.chars().take(8000).collect(),
                                        image,
                                        is_error,
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if tool_calls.is_empty() {
                    if !assistant_text.trim().is_empty() {
                        group.push(AgentMessage::Assistant {
                            text: assistant_text,
                            tool_calls: Vec::new(),
                        });
                    }
                } else {
                    let calls: Vec<ApiToolCall> = tool_calls
                        .into_iter()
                        .filter(|c| tool_results.iter().any(|(id, _, _, _)| id == &c.id))
                        .collect();
                    let results: Vec<(String, String, Option<String>, bool)> = tool_results
                        .into_iter()
                        .filter(|(id, _, _, _)| calls.iter().any(|c| &c.id == id))
                        .collect();
                    if calls.is_empty() {
                        if !assistant_text.trim().is_empty() {
                            group.push(AgentMessage::Assistant {
                                text: assistant_text,
                                tool_calls: Vec::new(),
                            });
                        }
                    } else {
                        group.push(AgentMessage::Assistant {
                            text: assistant_text,
                            tool_calls: calls,
                        });
                        for (id, content, image, is_error) in results {
                            group.push(AgentMessage::Tool {
                                tool_call_id: id,
                                content,
                                image,
                                is_error,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
        if !group.is_empty() {
            groups.push(group);
        }
    }
    // 从最新一组往前整组挑：至少保留 HISTORY_MIN_GROUPS 组（保证「当前输入 + 上一轮完整上下文」），
    // 其余更早的组在不超过条数预算时尽量带上；绝不拆开助手的 tool_calls 与它的 tool 结果。
    let total_groups = groups.len();
    let mut kept: Vec<Vec<AgentMessage>> = Vec::new();
    let mut kept_msgs = 0usize;
    for group in groups.into_iter().rev() {
        let fits = kept_msgs + group.len() <= HISTORY_MAX_PROTOCOL_MESSAGES;
        if kept.len() < HISTORY_MIN_GROUPS.min(total_groups) || fits {
            kept_msgs += group.len();
            kept.push(group);
        } else {
            break;
        }
    }
    kept.into_iter().rev().flatten().collect()
}

fn read_text_preview(path: &std::path::Path, max_chars: usize) -> String {
    match std::fs::read(path) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes).to_string();
            let total = text.chars().count();
            let mut out: String = text.chars().take(max_chars).collect();
            if total > max_chars {
                out.push_str(&format!("\n…（已截断，共 {total} 字符）"));
            }
            out
        }
        Err(e) => format!("读取失败：{e}"),
    }
}

/// 取工作目录最后一段作为短名称；空目录归入「未分组」。
pub fn project_name(working_dir: &str) -> String {
    let trimmed = working_dir.trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return "未分组".into();
    }
    trimmed
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

/// 规范化完整路径作为侧栏项目分组键（空目录返回空串，Windows 统一反斜杠与小写，避免同名不同路径串组）。
pub fn project_group_key(working_dir: &str) -> String {
    let trimmed = working_dir.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return String::new();
    }
    if cfg!(windows) {
        trimmed.replace('/', "\\").to_ascii_lowercase()
    } else {
        trimmed.replace('\\', "/")
    }
}

/// 项目分组展示名：当多个不同路径拥有相同末级目录名时，附带父级目录名消歧。
pub fn project_disambiguated_label(working_dir: &str, all_dirs: &[&str]) -> String {
    let base = project_name(working_dir);
    let my_key = project_group_key(working_dir);
    if my_key.is_empty() {
        return base;
    }
    let has_collision = all_dirs.iter().any(|other| {
        let ok = project_group_key(other);
        !ok.is_empty() && ok != my_key && project_name(other) == base
    });
    if !has_collision {
        return base;
    }
    let trimmed = working_dir.trim().trim_end_matches(['\\', '/']);
    let parent = trimmed
        .rsplit(['\\', '/'])
        .nth(1)
        .filter(|s| !s.is_empty());
    match parent {
        Some(p) => format!("{base} ({p})"),
        None => format!("{base} ({trimmed})"),
    }
}

/// 会话模式标签（与 Electron 版 `mode.*` 文案对齐）。
pub fn mode_label(mode: &str) -> &'static str {
    match mode.trim() {
        "wish" => "许愿模式",
        "builder" => "建造者",
        "qa" | "chat" => "问答模式",
        "auto" => "智能模式",
        _ => "智能模式",
    }
}

fn setting_bool(key: &str, default: bool) -> bool {
    data::get_setting(key)
        .map(|v| v.trim() == "true")
        .unwrap_or(default)
}

/// 解析某供应商这一轮可用的 API Key（本地端点 / 本地 CLI 允许空 key）。
pub(crate) fn turn_api_key(provider: &ProviderInfo) -> Result<String, String> {
    if provider.kind == "local-cli" {
        return Ok(String::new());
    }
    if let Some(key) = secrets::provider_key(&provider.id) {
        return Ok(key);
    }
    if crate::providers::is_local_url(&provider.base_url) {
        return Ok(String::new());
    }
    Err(format!(
        "未找到供应商「{}」的 API Key（secrets.json）。请先在设置里保存密钥。",
        provider.name
    ))
}

/// 把一次更新检查/下载结果写回 UI 状态（手动入口与定时调度共用）。
pub(crate) fn apply_update_result(s: &mut AppState, result: Result<UpdateCheckResult, String>) {
    match result {
        Ok(UpdateCheckResult::UpToDate(cur)) => {
            s.update_available = None;
            s.update_status = format!("已是最新版本（v{cur}）");
        }
        Ok(UpdateCheckResult::Available(info)) => {
            let v = info.version.clone();
            s.update_status = format!("发现 v{v}（自动下载已关闭，可点击「下载更新」）");
            s.update_available = Some(info);
        }
        Ok(UpdateCheckResult::Staged(p)) => {
            s.update_available = None;
            s.update_ready = Some(p.version.clone());
            s.update_status = format!(
                "已暂存 v{}（SHA-256 校验通过）。点击「重启并安装」自动替换并重启。",
                p.version
            );
            if !s.demo && setting_bool("agent.notifyCompletion", true) {
                let _ = crate::desktop::notify_update_ready(&p.version);
            }
        }
        Err(e) => s.update_status = e,
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前。
pub fn relative_time(ts_ms: i64) -> String {
    let diff = (now_ms() - ts_ms).max(0) / 1000;
    match diff {
        0..60 => "刚刚".into(),
        60..3600 => format!("{} 分钟前", diff / 60),
        3600..86400 => format!("{} 小时前", diff / 3600),
        _ => format!("{} 天前", diff / 86400),
    }
}
