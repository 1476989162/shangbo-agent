use super::*;

pub(super) fn main_panel(s: &AppState, t: &Palette) -> El {
    if s.file_view_open {
        return file_view_panel(s, t);
    }
    if s.settings_open {
        return settings_panel(s, t);
    }
    let conv = s.active_conv();
    let title = conv
        .map(|c| c.title.clone())
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| "尚搏 Agent".into());
    // 工作台展开时主区较窄：顶栏按钮收成纯图标（保留 tooltip/a11y label），模式胶囊只留模式名，
    // 避免挤压面包屑；完整「模式 · 自治」在非紧凑布局与输入区「🛡 自治」处始终可见。
    let compact = s.workbench_open && !s.workbench_collapsed;

    // 面包屑：📁 项目目录 / 会话标题（对齐 Electron header-left）。
    // 标题必须作为顶栏行的直接子项并带 grow(1)，Rune 才会在空间不足时正确截断为省略号。
    let mut crumb_leading: Vec<El> = Vec::new();
    if let Some(c) = conv
        && !c.working_dir.trim().is_empty() {
            crumb_leading.push(chip(
                format!("📁 {}", project_name(&c.working_dir)),
                t.surface,
                t.muted,
                Some(t.border),
            ));
            crumb_leading.push(
                text("/")
                    .font(theme::body_small())
                    .color(t.subtle)
                    .a11y_hidden(),
            );
        }

    // 顶栏模式胶囊：● 许愿模式 · 完全信任（当前模式 + 执行自治，对齐 Electron header-mode-pill）
    let mode_pill_text = if compact {
        effective_mode_name(s).to_string()
    } else {
        format!("{} · {}", effective_mode_name(s), s.autonomy.label())
    };
    let mode_pill = row()
        .key("header-mode-pill")
        .h(28.0)
        .px(10.0)
        .gap(5.0)
        .center_y()
        .radius(999.0)
        .fill(t.accent_soft)
        .border(1.0, t.accent.alpha(0.3))
        .a11y_hidden()
        .child(el().size(6.0, 6.0).radius(3.0).fill(t.accent).a11y_hidden())
        .child(
            text(mode_pill_text)
                .font(theme::label())
                .color(t.accent),
        );

    let theme_label = if s.dark { "浅色" } else { "深色" };
    let mut theme_toggle = row()
        .key("theme-toggle")
        .role("button")
        .label("切换深浅色主题")
        .focusable(true)
        .h(30.0)
        .px(if compact { 0.0 } else { 10.0 })
        .center()
        .radius(8.0)
        .fill(t.card)
        .border(1.0, t.border)
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.toggle_theme())
        .child(
            text(if compact { "◐" } else { theme_label })
                .font(theme::label())
                .color(t.muted),
        );
    if compact {
        theme_toggle = theme_toggle.w(30.0);
    }

    let mut topbar = row()
        .w_full()
        .h(54.0)
        .px(if compact { 14.0 } else { 22.0 })
        .gap(if compact { 6.0 } else { 8.0 })
        .center_y();
    for leading in crumb_leading {
        topbar = topbar.child(leading);
    }
    let topbar = topbar
        .child(
            text(title)
                .font(theme::title())
                .color(t.text)
                .truncate()
                .grow(1.0),
        )
        .child(mode_pill)
        .child(session_model_button(s, t))
        .child(file_view_button(t, compact))
        .child(export_button(t, compact))
        .child(workbench_button(s, t, compact))
        .child(settings_button(t))
        .child(theme_toggle);

    let mut main = col()
        .key("main")
        .grow(1.0)
        .h_full()
        .min_h(0.0)
        .min_w(0.0)
        .fill(t.bg)
        .child(topbar)
        .child(divider_h(t));
    if s.session_model_menu_open {
        main = main.child(session_model_menu(s, t));
    }
    main.child(chat_transcript(s, t)).child(composer(s, t))
}

/// 当前会话的生效模式名（输入区许愿开关优先，其次会话 mode 字段）。
pub(super) fn effective_mode_name(s: &AppState) -> &'static str {
    if s.wish_mode {
        return "许愿模式";
    }
    mode_label(s.active_conv().map(|c| c.mode.as_str()).unwrap_or(""))
}

#[cfg(test)]
pub(crate) fn mode_pill_for_test(s: &AppState) -> String {
    format!("{} · {}", effective_mode_name(s), s.autonomy.label())
}

/// 顶栏「会话级模型绑定」按钮：显示当前会话绑定（或跟随全局模型）。
pub(super) fn session_model_button(s: &AppState, t: &Palette) -> El {
    let conv = s.active_conv();
    let bound = conv
        .map(|c| !c.model.trim().is_empty() && !c.provider_id.trim().is_empty())
        .unwrap_or(false);
    let label = if bound {
        let c = conv.unwrap();
        let pname = s
            .providers
            .iter()
            .find(|p| p.id == c.provider_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| {
                if c.provider_id.is_empty() {
                    "会话模型".to_string()
                } else {
                    c.provider_id.clone()
                }
            });
        let mshort = c.model.rsplit('/').next().unwrap_or(c.model.as_str());
        format!("{} · {}", pname, mshort)
    } else {
        "跟随全局模型".to_string()
    };
    row()
        .key("session-model-select")
        .role("button")
        .label("为当前会话独立绑定模型或本机 CLI")
        .focusable(true)
        .h(30.0)
        .px(if s.workbench_open && !s.workbench_collapsed { 8.0 } else { 10.0 })
        .gap(4.0)
        .center_y()
        .radius(8.0)
        .fill(t.card)
        .border(1.0, if s.session_model_menu_open { t.accent.alpha(0.4) } else { t.border })
        .hover(t.hover)
        .on_press(|s: &mut AppState| {
            s.session_model_menu_open = !s.session_model_menu_open;
            if s.session_model_menu_open {
                s.effort_menu_open = false;
                s.model_menu_open = false;
                s.branch_menu_open = false;
            }
        })
        .child(
            text(label)
                .font(theme::label())
                .color(t.muted)
                .max_w(if s.workbench_open && !s.workbench_collapsed { 78.0 } else { 150.0 })
                .truncate(),
        )
        .child(
            text(if s.session_model_menu_open { "▴" } else { "▾" })
                .font(theme::label())
                .color(t.subtle)
                .a11y_hidden(),
        )
}

/// 展开的会话级模型选择面板（跟随全局模型 + 已启用供应商的模型列表）。
pub(super) fn session_model_menu(s: &AppState, t: &Palette) -> El {
    let conv = s.active_conv();
    let cur_pid = conv.map(|c| c.provider_id.clone()).unwrap_or_default();
    let cur_model = conv.map(|c| c.model.clone()).unwrap_or_default();
    let follow_selected = cur_pid.is_empty() && cur_model.is_empty();
    let follow = row()
        .key("session-model-follow")
        .role("button")
        .label("跟随全局模型")
        .focusable(true)
        .w_full()
        .px(10.0)
        .py(6.0)
        .radius(6.0)
        .fill(if follow_selected { t.accent_soft } else { Color::TRANSPARENT })
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.set_session_model(None))
        .child(
            text(format!(
                "{}跟随全局模型（{}）",
                if follow_selected { "✓ " } else { "　 " },
                s.model
            ))
            .font(theme::label())
            .color(if follow_selected { t.accent } else { t.text }),
        );
    let mut options = col().w_full().gap(1.0).child(follow);
    let mut count = 0usize;
    for p in s.providers.iter().filter(|p| p.enabled) {
        for m in &p.models {
            if !crate::providers::is_visible(&s.provider_hidden, &p.id, m) {
                continue;
            }
            if count >= 120 {
                break;
            }
            count += 1;
            let selected = cur_pid == p.id && cur_model == *m;
            let pid = p.id.clone();
            let model = m.clone();
            let mshort = m.rsplit('/').next().unwrap_or(m.as_str());
            options = options.child(
                row()
                    .key(format!("session-model-opt-{}-{m}", p.id))
                    .role("button")
                    .label(format!("绑定会话模型 {} · {m}", p.name))
                    .focusable(true)
                    .w_full()
                    .px(10.0)
                    .py(5.0)
                    .radius(6.0)
                    .fill(if selected { t.accent_soft } else { Color::TRANSPARENT })
                    .hover(t.hover)
                    .on_press(move |s: &mut AppState| {
                        s.set_session_model(Some((pid.clone(), model.clone())))
                    })
                    .child(
                        text(format!("{} · {}", p.name, mshort))
                            .font(theme::label())
                            .color(if selected { t.accent } else { t.text })
                            .truncate(),
                    ),
            );
        }
    }
    if count == 0 {
        options = options.child(
            text("没有已启用的供应商模型（可到 设置 → 模型与网关 配置）。")
                .font(theme::label())
                .color(t.subtle)
                .px(10.0)
                .py(6.0),
        );
    }
    col()
        .key("session-model-menu")
        .w_full()
        .px(22.0)
        .py(8.0)
        .gap(4.0)
        .fill(t.surface)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text("为当前会话独立绑定模型或本机 CLI（多会话并行互不干扰）")
                        .font(theme::label())
                        .color(t.subtle)
                        .grow(1.0),
                )
                .child(
                    row()
                        .key("session-model-close")
                        .role("button")
                        .label("关闭会话模型面板")
                        .focusable(true)
                        .h(24.0)
                        .px(8.0)
                        .center()
                        .radius(6.0)
                        .hover(t.hover)
                        .on_press(|s: &mut AppState| s.session_model_menu_open = false)
                        .child(text("关闭").font(theme::label()).color(t.muted)),
                ),
        )
        .child(
            col()
                .w_full()
                .max_h(220.0)
                .scroll(ScrollSpec::default())
                .child(options),
        )
}

pub(super) fn chat_transcript(s: &AppState, t: &Palette) -> El {
    let msgs = s.active_messages();
    // 代码视图与 Electron 一致：取消对话栏 800px 上限并加宽内边距；协同视图保持居中窄栏。
    let code_mode = s.view_mode == "code";
    // 底部留白大于顶部：composer 带（上下文行+输入框+工具栏）静态占位在
    // 滚动区之外，正文末行滚到底时仍完整可见、不被浮动工具栏遮挡（#175）。
    let mut inner = col()
        .key("transcript-inner")
        .w_full()
        .px(if code_mode { 32.0 } else { 24.0 })
        .pt(22.0)
        .pb(36.0)
        .gap(18.0);
    if !code_mode {
        inner = inner.max_w(CONTENT_MAX).self_center();
    }

    if msgs.is_empty() {
        inner = inner.child(empty_state(t));
    } else {
        let artifacts_count = s.wb_artifacts().len();
        for (idx, m) in msgs.iter().enumerate() {
            let branch = s.branches.get(&m.id);
            inner = inner.child(message_view(
                s,
                m,
                idx,
                idx + 1 == msgs.len(),
                branch,
                t,
                s.dark,
                code_mode,
                artifacts_count,
                &s.expanded_tools,
            ));
        }
    }

    // 不用 h_full()：100% 高会让滚动区 claim 父容器全高、与底部 composer
    // 兄弟节点重叠（#175 工具栏遮挡正文）；grow(1)+min_h(0) 只占剩余空间。
    let scroll = col()
        .key("transcript")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .scroll(ScrollSpec::stick_bottom())
        .child(inner);
    match segment_rail_opt(s, t) {
        // 右侧固定分段器（类似阅读器的章节刻度）：长工具链消息按段切成若干短刻度，
        // 点击某一刻度把对话区滚动定位到对应工具卡片 / 最终回复，当前段高亮主色。
        Some(rail) => row()
            .key("transcript-row")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(col().grow(1.0).min_w(0.0).min_h(0.0).child(scroll))
            .child(rail),
        None => scroll,
    }
}

/// 分段器分段计划：把长工具链按顺序切分为最多 9 组工具段 + 1 段最终回复（总计最多 10 段）。
/// 返回 `(滚动目标 key, 无障碍标签)` 列表；消息工具调用不足 4 次时不启用分段器。
pub(super) fn segment_plan(msgs: &[ChatMessage], msg_index: usize) -> Vec<(String, String)> {
    let Some(m) = msgs.get(msg_index) else {
        return Vec::new();
    };
    let n = m.tool_runs.len();
    if m.role != "assistant" || n < 4 {
        return Vec::new();
    }
    let has_body = !m.text.trim().is_empty();
    let tool_segs = if has_body { n.min(9) } else { n.min(10) };
    let mut out: Vec<(String, String)> = Vec::new();
    for k in 0..tool_segs {
        let start = k * n / tool_segs;
        let end = (k + 1) * n / tool_segs;
        if end <= start {
            continue;
        }
        let label = if end - start <= 1 {
            format!(
                "第 {} 段：工具 {}/{} · {}",
                out.len() + 1,
                start + 1,
                n,
                m.tool_runs[start].name
            )
        } else {
            format!(
                "第 {} 段：工具 {}–{}（共 {} 个）",
                out.len() + 1,
                start + 1,
                end,
                n
            )
        };
        out.push((format!("tool-card-{msg_index}-{start}"), label));
    }
    if has_body {
        out.push((
            format!("msg-body-{msg_index}"),
            format!("第 {} 段：最终回复", out.len() + 1),
        ));
    }
    out
}

/// 分段器（右侧纵向刻度导航）：仅在当前会话最后一条长工具链消息（工具调用 ≥ 4）时显示。
pub(super) fn segment_rail_opt(s: &AppState, t: &Palette) -> Option<El> {
    let idx = s.segmented_message_index()?;
    let msgs = s.active_messages();
    let plan = segment_plan(msgs, idx);
    if plan.len() < 2 {
        return None;
    }
    let msg_id = msgs[idx].id.clone();
    let active = s.active_segment(&msg_id, plan.len());
    let mut rail = col()
        .key("segment-rail")
        .w(30.0)
        .h_full()
        .justify_center()
        .items_center()
        .gap(5.0)
        .px(7.0);
    for (k, (target, label)) in plan.into_iter().enumerate() {
        let is_active = k == active;
        let msg_for_press = msg_id.clone();
        let target_for_press = target.clone();
        rail = rail.child(
            row()
                .key(format!("segment-{k}"))
                .role("button")
                .label(format!("{label}（点击跳转到这一段）"))
                .focusable(true)
                .w(20.0)
                .h(11.0)
                .center()
                .radius(4.0)
                .hover(t.hover)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    s.focus_segment(&msg_for_press, k);
                    tx.scroll_center_in_instant("transcript", target_for_press.clone());
                })
                .child(
                    el()
                        .w(if is_active { 14.0 } else { 10.0 })
                        .h(3.0)
                        .radius(2.0)
                        .fill(if is_active { t.accent } else { t.border })
                        .a11y_hidden(),
                ),
        );
    }
    Some(rail)
}

/// 代码视图的 Markdown 排版：正文换等宽字体、缩到 13px（Electron：`font-family: var(--font-mono); font-size: 13px; line-height: 1.62`）。
pub(super) fn markdown_style(dark: bool, code_mode: bool) -> MarkdownStyle {
    if !code_mode {
        return MarkdownStyle::neutral(dark);
    }
    let mut kit = rune_kit_core::Kit::neutral(dark).with_text_scale(13.0 / 14.0);
    kit.ty.body = kit.ty.body.mono();
    MarkdownStyle::from_kit(&kit)
}

/// 执行过程时间线卡片里的 Markdown 排版：当前步稍清晰，历史步略紧凑，行内代码正常高亮渲染。
fn timeline_markdown_style(dark: bool, code_mode: bool, active: bool) -> MarkdownStyle {
    let scale = if active { 13.5 / 14.0 } else { 12.5 / 14.0 };
    let mut kit = rune_kit_core::Kit::neutral(dark).with_text_scale(scale);
    if code_mode {
        kit.ty.body = kit.ty.body.mono();
    }
    MarkdownStyle::from_kit(&kit)
}

/// 提取折叠标题右侧的单行摘要预览（取最近一步或第一步首句，截断到 44 字）。
fn timeline_preview(steps: &[crate::data::ProcessStep], streaming: bool) -> String {
    let raw = if streaming {
        steps.last().map(|s| s.text.as_str())
    } else {
        steps.first().map(|s| s.text.as_str())
    }
    .unwrap_or("");
    let one_line: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = one_line.chars();
    let head: String = chars.by_ref().take(44).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn truncate_tool_chip(label: &str, max_chars: usize) -> String {
    let mut chars = label.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// 可折叠的 Agent 执行过程时间线卡片：
/// - 运行中默认展开，历史步骤弱化、当前最新一步高亮，底部常驻实时活动状态条；
/// - 完成后默认收起为单行摘要，点击标题可展开回看全部旁白步骤与每步调用的工具标签。
#[allow(clippy::too_many_arguments)]
fn process_timeline_card(
    msg_id: &str,
    index: usize,
    steps: &[crate::data::ProcessStep],
    streaming: bool,
    expanded: bool,
    activity: Option<&str>,
    t: &Palette,
    dark: bool,
    code_mode: bool,
) -> El {
    let total_tools: usize = steps.iter().map(|st| st.tools.len()).sum();
    let title_text = if streaming {
        format!("执行过程 · 第 {} 步", steps.len())
    } else if total_tools > 0 {
        format!("执行过程 · {} 步 · {} 个操作", steps.len(), total_tools)
    } else {
        format!("执行过程 · {} 步", steps.len())
    };
    let preview = timeline_preview(steps, streaming);
    let id_for_press = msg_id.to_string();

    let mut header = row()
        .key(format!("process-timeline-toggle-{index}"))
        .w_full()
        .gap(8.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .role("button")
        .label(format!(
            "{}：{}",
            title_text,
            if expanded { "收起" } else { "展开" }
        ))
        .focusable(true)
        .hover(t.hover)
        .on_press(move |s: &mut AppState| s.toggle_process_expanded(&id_for_press, expanded))
        .child(
            text(if expanded { "▾" } else { "▸" })
                .font(theme::label())
                .color(t.subtle)
                .a11y_hidden(),
        )
        .child(
            el()
                .size(7.0, 7.0)
                .radius(3.5)
                .fill(if streaming { t.accent } else { t.subtle.alpha(0.6) })
                .a11y_hidden(),
        )
        .child(
            text(title_text)
                .font(theme::label())
                .color(if streaming { t.text } else { t.muted }),
        );
    if !expanded && !preview.is_empty() {
        header = header.child(
            text(preview)
                .font(theme::label())
                .color(t.subtle)
                .truncate()
                .grow(1.0),
        );
    } else {
        header = header.child(spacer());
    }
    header = header.child(
        text(if expanded { "收起" } else { "展开" })
            .font(theme::label())
            .color(if expanded { t.subtle } else { t.accent }),
    );

    let mut card = if code_mode {
        col().w_full()
    } else {
        col().w_full().max_w(700.0)
    };
    card = card
        .key(format!("process-timeline-{index}"))
        .radius(10.0)
        .fill(t.surface)
        .border(
            1.0,
            if streaming {
                t.accent.alpha(0.32)
            } else {
                t.border
            },
        )
        .child(header);

    if expanded {
        let mut body = col()
            .key(format!("process-timeline-body-{index}"))
            .w_full()
            .px(12.0)
            .py(10.0)
            .gap(8.0);
        let last_idx = steps.len().saturating_sub(1);
        for (step_idx, step) in steps.iter().enumerate() {
            let is_last = step_idx == last_idx;
            let is_active = streaming && is_last;

            let mut rail = col().w(12.0).items_center().gap(4.0).child(el().h(5.0));
            rail = rail.child(
                el()
                    .size(
                        if is_active { 8.0 } else { 6.0 },
                        if is_active { 8.0 } else { 6.0 },
                    )
                    .radius(if is_active { 4.0 } else { 3.0 })
                    .fill(if is_active {
                        t.accent
                    } else {
                        t.subtle.alpha(0.55)
                    })
                    .a11y_hidden(),
            );
            if !is_last {
                rail = rail.child(
                    el()
                        .w(1.5)
                        .grow(1.0)
                        .min_h(12.0)
                        .radius(1.0)
                        .fill(t.border)
                        .a11y_hidden(),
                );
            }

            let md = Markdown::new(step.text.trim())
                .selectable(true)
                .render(&timeline_markdown_style(dark, code_mode, is_active));
            let mut step_box = col().grow(1.0).min_w(0.0).gap(5.0);
            if is_active {
                step_box = step_box.child(
                    col()
                        .key(format!("process-step-active-{index}"))
                        .w_full()
                        .px(10.0)
                        .py(8.0)
                        .radius(8.0)
                        .fill(t.accent_soft)
                        .border(1.0, t.accent.alpha(0.28))
                        .child(md),
                );
            } else {
                step_box = step_box.child(col().w_full().pb(2.0).child(md));
            }

            if !step.tools.is_empty() {
                let mut tools_row = row().w_full().gap(5.0).center_y();
                for tool_label in step.tools.iter().take(3) {
                    tools_row = tools_row.child(chip(
                        truncate_tool_chip(tool_label, 28),
                        t.bg,
                        t.subtle,
                        Some(t.border),
                    ));
                }
                if step.tools.len() > 3 {
                    tools_row = tools_row.child(chip(
                        format!("+{}", step.tools.len() - 3),
                        t.bg,
                        t.subtle,
                        Some(t.border),
                    ));
                }
                step_box = step_box.child(tools_row);
            }

            body = body.child(row().w_full().gap(10.0).child(rail).child(step_box));
        }
        card = card.child(divider_h(t)).child(body);
    }

    if streaming
        && let Some(act) = activity
    {
        card = card.child(divider_h(t)).child(
            row()
                .w_full()
                .px(12.0)
                .py(7.0)
                .gap(6.0)
                .center_y()
                .fill(t.accent_soft.alpha(0.45))
                .child(
                    text(format!("⚙ {act}"))
                        .key(format!("msg-activity-{index}"))
                        .font(theme::label())
                        .color(t.accent)
                        .wrap(),
                ),
        );
    }

    card
}

pub(super) fn empty_state(t: &Palette) -> El {
    col()
        .w_full()
        .py(72.0)
        .center()
        .gap(10.0)
        .child(logo_badge(44.0, t))
        .child(text("开始新的对话").font(theme::title()).color(t.text))
        .child(
            text("在下方输入消息开始对话，支持粘贴图片、工具调用与多会话并行。")
                .font(theme::body_small())
                .color(t.muted)
                .wrap()
                .max_w(420.0),
        )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn message_view(
    s: &AppState,
    m: &ChatMessage,
    index: usize,
    is_last: bool,
    branch: Option<&crate::data::BranchInfo>,
    t: &Palette,
    dark: bool,
    code_mode: bool,
    artifacts_count: usize,
    expanded_tools: &std::collections::HashSet<String>,
) -> El {
    if m.role == "user" {
        let queued = m.status == "queued";
        let mut bubble = col()
            .max_w(620.0)
            .px(14.0)
            .py(10.0)
            .radius(12.0)
            .fill(t.bubble)
            .border(1.0, if queued { t.accent.alpha(0.55) } else { t.bubble_border });
        if !m.text.is_empty() {
            bubble = bubble.child(
                text(m.text.clone())
                    .key(format!("msg-user-text-{}", m.id))
                    .font(theme::body())
                    .color(t.text)
                    .wrap_anywhere()
                    // 只读文本可拖选 / 双击选词 / Ctrl+C 复制（对齐桌面聊天界面）。
                    .selectable(true),
            );
        }
        let imgs = s.cached_image_blocks(&m.id, &m.raw_blocks);
        if !imgs.is_empty() {
            let mut strip = row().gap(6.0);
            for (j, block) in imgs.iter().enumerate() {
                let file_name = block
                    .get("file")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|f| f.rsplit(['/', '\\']).next())
                    .filter(|name| !name.trim().is_empty())
                    .map(str::to_string);
                let title = file_name.unwrap_or_else(|| format!("图片附件 {}", j + 1));
                let block_for_press = block.clone();
                let title_for_press = title.clone();
                let mut tile = el()
                    .key(format!("msg-img-{}-{index}-{j}", m.id))
                    .role("button")
                    .label(format!("放大预览图片：{title}"))
                    .focusable(true)
                    .w(132.0)
                    .h(96.0)
                    .radius(8.0)
                    .fill(t.surface)
                    .border(1.0, t.border)
                    .hover(t.hover)
                    .on_press(move |s: &mut AppState| {
                        s.open_image_preview(
                            block_for_press.clone(),
                            title_for_press.clone(),
                            "消息图片附件",
                        );
                    });
                if let Some(px) = crate::images::bubble_preview_async(block, 480, s.app_handle.as_ref()) {
                    tile = tile.pixels_fit(&px, SurfaceFit::Fit);
                }
                strip = strip.child(tile);
            }
            bubble = bubble.child(strip);
        }
        // 运行中排队中的用户消息（对齐 Electron MessageItem queued-row）：
        // 显示「排队中」+ 转为指导（不等排队，立即注入当前任务）/ 编辑 / 撤回；点「编辑」变行内编辑框。
        if queued {
            let editing = s
                .queued_edit
                .as_ref()
                .filter(|(id, _)| id == &m.id)
                .map(|(_, buf)| buf);
            let pos = s.queued_position(&m.id);
            let mut panel = col().max_w(620.0).gap(6.0);
            if let Some(buf) = editing {
                panel = panel
                    .child(
                        text_input(buf, theme::body_small())
                            .key(format!("queued-edit-input-{}", m.id))
                            .label("编辑排队消息")
                            .w(560.0)
                            .h(72.0)
                            .fill(t.surface)
                            .border(1.0, t.accent)
                            .color(t.text)
                            .on_edit(|s: &mut AppState| s.queued_edit_mut())
                            .on_submit(|s: &mut AppState, _tx: &mut Tx| s.commit_queued_edit()),
                    )
                    .child(
                        row()
                            .gap(6.0)
                            .child(small_action_button(
                                format!("queued-save-{}", m.id),
                                "保存",
                                t,
                                move |s: &mut AppState| s.commit_queued_edit(),
                            ))
                            .child(small_action_button(
                                format!("queued-edit-cancel-{}", m.id),
                                "取消",
                                t,
                                move |s: &mut AppState| s.cancel_edit_queued(),
                            )),
                    );
            } else {
                let id_steer = m.id.clone();
                let id_edit = m.id.clone();
                let id_cancel = m.id.clone();
                panel = panel.child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(
                            text(format!("● 排队中（第 {pos} 条）· 当前回复完成后自动处理"))
                                .font(theme::label())
                                .color(t.accent),
                        )
                        .child(small_action_button(
                            format!("queued-steer-{}", m.id),
                            "转为指导",
                            t,
                            move |s: &mut AppState| s.steer_queued_message(&id_steer),
                        ))
                        .child(small_action_button(
                            format!("queued-edit-{}", m.id),
                            "编辑",
                            t,
                            move |s: &mut AppState| s.begin_edit_queued(&id_edit),
                        ))
                        .child(small_action_button(
                            format!("queued-cancel-{}", m.id),
                            "撤回",
                            t,
                            move |s: &mut AppState| s.cancel_queued_message(&id_cancel),
                        )),
                );
            }
            return row()
                .key(format!("msg-{}-{index}", m.id))
                .w_full()
                .justify_end()
                .child(
                    col()
                        .max_w(620.0)
                        .gap(4.0)
                        .items_end()
                        .child(bubble)
                        .child(panel),
                );
        }
        // 被「停止生成」取消的排队消息：保留在界面上但标明未发送。
        if m.status == "aborted" {
            return row()
                .key(format!("msg-{}-{index}", m.id))
                .w_full()
                .justify_end()
                .child(
                    col()
                        .max_w(620.0)
                        .gap(4.0)
                        .items_end()
                        .child(bubble)
                        .child(text("已取消（未发送）").font(theme::label()).color(t.subtle)),
                );
        }
        return row()
            .key(format!("msg-{}-{index}", m.id))
            .w_full()
            .justify_end()
            .child(bubble);
    }

    let mut header = row()
        .gap(8.0)
        .center_y()
        .child(logo_badge(20.0, t))
        .child(text("尚搏 Agent").font(theme::label()).color(t.muted));
    if !m.model.trim().is_empty() {
        let short_model = m
            .model
            .rsplit('/')
            .next()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(m.model.as_str())
            .to_string();
        header = header.child(chip(short_model, t.surface, t.muted, Some(t.border)));
    }
    // 状态徽标：● 完成 / ● 运行中 / ● 已中断 / ● 失败（对齐 Electron assistant-state）
    let (state_label, state_color) = if m.status == "streaming" {
        ("● 运行中", t.accent)
    } else if m.status == "aborted" {
        ("● 已中断", t.warning)
    } else if m.status == "error" {
        ("● 失败", t.warning)
    } else {
        ("● 完成", if dark { Color::srgb_u8(74, 222, 128) } else { Color::srgb_u8(22, 163, 74) })
    };
    header = header.child(text(state_label).font(theme::label()).color(state_color));
    header = header.child(
            text(relative_time(m.created_at))
                .font(theme::label())
                .color(t.subtle),
        );
    if m.tool_count > 0 {
        header = header.child(
            text(format!("{} 个操作", m.tool_count))
                .font(theme::label())
                .color(t.subtle),
        );
    }

    let is_streaming = m.status == "streaming";
    let activity = s
        .stream_activity
        .get(&m.id)
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());

    // 拆分「执行过程旁白步骤」与「最终回复正文」：
    // - 流式运行中：按轮次展示时间线步骤（默认展开，当前步高亮）；
    // - 完成后：从 raw_blocks 抽出工具调用之前的多轮旁白放进可折叠时间线（默认收起），主正文只留最终结论。
    let (process_steps, final_body) = if is_streaming {
        let live_steps: Vec<crate::data::ProcessStep> = s
            .stream_steps
            .get(&m.id)
            .map(|list| {
                list.iter()
                    .filter(|st| !st.text.trim().is_empty())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        if !live_steps.is_empty() {
            (live_steps, String::new())
        } else if !m.text.trim().is_empty() {
            let fallback_steps = m
                .text
                .split("\n\n")
                .map(str::trim)
                .filter(|seg| !seg.is_empty())
                .map(|seg| crate::data::ProcessStep {
                    text: seg.to_string(),
                    tools: Vec::new(),
                })
                .collect();
            (fallback_steps, String::new())
        } else {
            (Vec::new(), String::new())
        }
    } else if !m.raw_blocks.trim().is_empty() {
        let (steps, final_text) = crate::data::split_process_and_final(&m.raw_blocks);
        if steps.is_empty() && final_text.is_empty() {
            (Vec::new(), m.text.clone())
        } else {
            (steps, final_text)
        }
    } else {
        (Vec::new(), m.text.clone())
    };

    let body = if is_streaming {
        if process_steps.is_empty() {
            // 尚未吐出任何文字时保留轻量状态行（「正在执行 …」或「正在思考…」）。
            match activity.as_deref() {
                Some(act) => format!("⚙ {act}"),
                None => "正在思考…（等待模型响应，输出会实时显示在这里）".to_string(),
            }
        } else {
            String::new()
        }
    } else if final_body.is_empty() {
        if m.error.is_some() || !process_steps.is_empty() {
            String::new()
        } else {
            "（本轮仅调用工具，没有正文输出）".to_string()
        }
    } else {
        final_body
    };

    let mut body_col = if code_mode {
        col().key(format!("msg-body-{index}")).w_full()
    } else {
        col().key(format!("msg-body-{index}")).max_w(700.0).w_full()
    };
    if !body.is_empty() {
        if is_streaming {
            let style = if code_mode {
                rune::TextStyle::new(13.0, 400.0).mono().lh(21.06)
            } else {
                theme::body()
            };
            body_col = body_col.child(
                text(body)
                    .key(format!("msg-stream-status-{index}"))
                    .font(style)
                    .color(t.muted)
                    .wrap_anywhere()
                    .selectable(true),
            );
        } else {
            body_col = body_col.child(
                Markdown::new(body.as_str())
                    // 助手正文可自由选择 / 复制片段（选择是整条消息一个 selection group）。
                    .selectable(true)
                    .render(&markdown_style(dark, code_mode)),
            );
        }
    }
    if let Some(err) = &m.error {
        body_col = body_col.child(
            col()
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(8.0)
                .fill(t.surface)
                .border(1.0, t.warning.alpha(0.45))
                .child(
                    text(format!("请求失败：{err}"))
                        .font(theme::body_small())
                        .color(t.warning)
                        .wrap_anywhere(),
                ),
        );
    }

    let mut result_col = col()
        .key(format!("msg-{}-{index}", m.id))
        .w_full()
        .gap(6.0)
        .child(header);

    if !process_steps.is_empty() {
        let expanded = s
            .process_expanded
            .get(&m.id)
            .copied()
            .unwrap_or(is_streaming);
        result_col = result_col.child(process_timeline_card(
            &m.id,
            index,
            &process_steps,
            is_streaming,
            expanded,
            activity.as_deref(),
            t,
            dark,
            code_mode,
        ));
    }

    // 工具调用记录放在正文之前：先看到「做了什么」，最后落在消息最底部的才是最终回复
    // （用户反馈：工具记录排在回复下面，每次都要往上翻才能看到结论）。
    if !m.tool_runs.is_empty() {
        let mut tools_col = if code_mode {
            col().w_full().gap(4.0)
        } else {
            col().w_full().max_w(700.0).gap(4.0)
        };
        for (run_idx, run) in m.tool_runs.iter().enumerate() {
            // 工具卡片默认折叠：只显示标题行（工具名 + 摘要 + 完成/失败 + 展开箭头），
            // 点击标题行才展开完整结果预览（对齐 Electron 的 <details> 折叠卡片）。
            let expand_key = format!("{}-{run_idx}", m.id);
            let has_preview = !run.result_preview.is_empty() || run.image.is_some();
            let expanded = has_preview && expanded_tools.contains(&expand_key);

            let mut head = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .px(10.0)
                .py(6.0);
            if has_preview {
                let key_for_press = expand_key.clone();
                head = head
                    .key(format!("tool-card-{index}-{run_idx}"))
                    .role("button")
                    .label(format!(
                        "工具 {}：{}",
                        run.name,
                        if expanded { "收起结果" } else { "展开结果" }
                    ))
                    .focusable(true)
                    .hover(t.hover)
                    .on_press(move |s: &mut AppState| s.toggle_tool_expanded(&key_for_press))
                    .child(
                        text(if expanded { "▾" } else { "▸" })
                            .font(theme::label())
                            .color(t.subtle)
                            .a11y_hidden(),
                    );
            }
            if run.image.is_some() {
                head = head.child(chip(
                    "含图".into(),
                    t.accent_soft,
                    t.accent,
                    Some(t.accent.alpha(0.3)),
                ));
            }
            head = head
                .child(
                    text(format!("工具 · {}", run.name))
                        .font(theme::label())
                        .color(t.muted),
                )
                .child(
                    text(run.summary.clone())
                        .font(theme::label())
                        .color(t.subtle)
                        .truncate()
                        .grow(1.0),
                )
                .child(chip(
                    if run.is_error { "失败".into() } else { "完成".into() },
                    if run.is_error { t.surface } else { t.accent_soft },
                    if run.is_error { t.warning } else { t.accent },
                    Some(if run.is_error {
                        t.warning.alpha(0.4)
                    } else {
                        t.accent.alpha(0.3)
                    }),
                ));

            let mut card = col()
                .w_full()
                .radius(8.0)
                .fill(t.surface)
                .border(1.0, t.border)
                .child(head);
            if expanded {
                let mut detail = col()
                    .key(format!("tool-result-{index}-{run_idx}"))
                    .w_full()
                    .px(10.0)
                    .py(8.0)
                    .gap(6.0);
                if !run.result_preview.is_empty() {
                    detail = detail.child(
                        text(run.result_preview.clone())
                            .font(theme::label())
                            .color(t.muted)
                            .wrap_anywhere()
                            .selectable(true),
                    );
                }
                // 工具结果附图（MCP 识图/生图、computer_screenshot）：展开卡片时直接渲染缩略图，
                // 让用户看到模型「看到了什么」。
                if let Some(block) = &run.image
                    && let Some(px) = crate::images::bubble_preview_async(block, 640, s.app_handle.as_ref()) {
                        let block_for_press = block.clone();
                        let title = format!("{} 返回的图片", run.name);
                        detail = detail.child(
                            el()
                                .key(format!("tool-image-{index}-{run_idx}"))
                                .role("button")
                                .label(format!("放大预览工具结果图片：{}", run.name))
                                .focusable(true)
                                .hover(t.hover)
                                .on_press(move |s: &mut AppState| {
                                    s.open_image_preview(
                                        block_for_press.clone(),
                                        title.clone(),
                                        "工具结果附图",
                                    );
                                })
                                .w(320.0)
                                .h(200.0)
                                .radius(6.0)
                                .fill(t.bg)
                                .border(1.0, t.border)
                                .pixels_fit(&px, SurfaceFit::Fit),
                        );
                    }
                card = card.child(divider_h(t)).child(detail);
            }
            tools_col = tools_col.child(card);
        }
        result_col = result_col.child(tools_col);
    }

    // 正文 / 最终回复永远在工具卡片之后（消息最下方），底部操作栏紧随其后。
    result_col = result_col.child(body_col);

    if m.role == "assistant" && m.status != "streaming" {
        let copy_text = m.text.clone();
        // 底部右侧：优先显示 Token 用量「2.04M tokens · 22 步」，没有用量时退回「N 步」。
        let usage_label = if m.usage_total > 0 {
            let mut label = format!("{} tokens", crate::workbench::format_token_count(m.usage_total));
            if m.usage_requests > 1 {
                label.push_str(&format!(" · {} 步", m.usage_requests));
            }
            label
        } else if m.tool_count > 0 {
            format!("{} 步", m.tool_count)
        } else {
            String::new()
        };
        let mut foot = if code_mode {
            row().w_full().gap(6.0).center_y()
        } else {
            row().w_full().max_w(700.0).gap(6.0).center_y()
        };
        if let Some(b) = branch.filter(|b| b.total > 1) {
            let nav_btn = |key: String, label: &str, glyph: &str, target: Option<String>| -> El {
                let g = glyph.to_string();
                let mut btn = row()
                    .key(key)
                    .role("button")
                    .label(label.to_string())
                    .focusable(true)
                    .px(7.0)
                    .py(2.0)
                    .radius(6.0)
                    .hover(t.hover)
                    .child(text(g).font(theme::label()).color(if target.is_some() { t.muted } else { t.subtle }));
                if let Some(leaf) = target {
                    btn = btn.on_press(move |s: &mut AppState| s.switch_branch(&leaf));
                }
                btn
            };
            foot = foot
                .child(nav_btn(
                    format!("branch-prev-{index}"),
                    "上一条回复",
                    "‹",
                    b.prev_id.clone(),
                ))
                .child(text(format!("{}/{}", b.index, b.total)).font(theme::label()).color(t.subtle))
                .child(nav_btn(
                    format!("branch-next-{index}"),
                    "下一条回复",
                    "›",
                    b.next_id.clone(),
                ));
        }
        foot = foot.child(
                row()
                    .key(format!("copy-msg-{index}"))
                    .role("button")
                    .label("复制")
                    .focusable(true)
                    .px(8.0)
                    .py(3.0)
                    .radius(6.0)
                    .hover(t.hover)
                    .on_press(move |_s: &mut AppState, tx: &mut Tx| tx.copy(copy_text.clone()))
                    .child(text("复制").font(theme::label()).color(t.muted)),
            );
        if is_last {
            let regen_id = m.id.clone();
            foot = foot.child(
                row()
                    .key(format!("regen-msg-{index}"))
                    .role("button")
                    .label("重新生成")
                    .focusable(true)
                    .px(8.0)
                    .py(3.0)
                    .radius(6.0)
                    .hover(t.hover)
                    .on_press(move |s: &mut AppState| s.regenerate_message(&regen_id))
                    .child(text("重新生成").font(theme::label()).color(t.muted)),
            );
        }
        // 「📦 查看所有产物 (N) >」：会话里有产物时出现在消息底部操作栏（对齐 Electron）。
        let artifact_count = artifacts_count;
        if artifact_count > 0 {
            foot = foot.child(
                row()
                    .key(format!("msg-artifacts-{index}"))
                    .role("button")
                    .label("在右侧工作台查看全部会话产物")
                    .focusable(true)
                    .px(8.0)
                    .py(3.0)
                    .gap(3.0)
                    .center_y()
                    .radius(6.0)
                    .hover(t.hover)
                    .on_press(|s: &mut AppState| s.wb_open_dashboard())
                    .child(
                        text(format!("📦 查看所有产物 ({artifact_count}) ›"))
                            .font(theme::label())
                            .color(t.accent),
                    ),
            );
        }
        foot = foot.child(spacer());
        if !usage_label.is_empty() {
            foot = foot.child(text(usage_label).font(theme::label()).color(t.subtle));
        }
        result_col = result_col.child(foot);
    }

    result_col
}

/// 上下文窗口徽标：优先按 1024 进制显示整 M/K（4194304 → 4M、1048576 → 1M），
/// 否则按十进制四舍五入（1000000 → 1M、200000 → 200K）。
pub(crate) fn format_context_window(tokens: i64) -> String {
    let t = tokens.max(0);
    const MIB: i64 = 1024 * 1024;
    const KIB: i64 = 1024;
    if t >= 1_000_000 {
        if t % MIB == 0 {
            return format!("{}M", t / MIB); // 4194304 → 4M、1048576 → 1M
        }
        if t % 1_000_000 == 0 {
            return format!("{}M", t / 1_000_000); // 1000000 → 1M、2000000 → 2M
        }
        let m = t as f64 / 1_000_000.0;
        let r = m.round();
        return if (m - r).abs() < 0.1 {
            format!("{r}M")
        } else {
            format!("{m:.1}M")
        };
    }
    if t >= 1_000 {
        if t % 1_000 == 0 {
            return format!("{}K", t / 1_000); // 128000 → 128K、200000 → 200K
        }
        if t % KIB == 0 {
            return format!("{}K", t / KIB); // 262144 → 256K、983040 → 960K
        }
        return format!("{}K", (t as f64 / 1_000.0).round() as i64);
    }
    t.to_string()
}
