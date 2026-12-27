use super::*;

pub(super) fn composer_context_row(s: &AppState, t: &Palette) -> El {
    let bound_dir = s
        .active_conv()
        .map(|c| c.working_dir.trim().to_string())
        .unwrap_or_default();
    let has_dir = !bound_dir.is_empty();
    let project = if has_dir {
        project_name(&bound_dir)
    } else {
        "点击绑定本地工程目录".to_string()
    };
    let folder_chip = {
        let mut c = row()
            .key("composer-folder-chip")
            .role("button")
            .label("绑定本地工程目录")
            .focusable(true)
            .h(24.0)
            .px(8.0)
            .gap(4.0)
            .center_y()
            .radius(6.0)
            .fill(t.surface)
            .border(1.0, t.border)
            .hover(t.hover)
            .on_press(|_: &mut AppState, tx: &mut Tx| {
                let options = FileDialogOptions {
                    title: "绑定本地工程目录".into(),
                    ..Default::default()
                };
                tx.open_folder(options, |s: &mut AppState, result, _| match result {
                    Ok(Some(path)) => s.bind_folder_to_active(&path.to_string_lossy()),
                    Ok(None) => {}
                    Err(e) => s.notice = Some(format!("打开文件夹选择框失败：{e}")),
                });
            })
            .child(
                text(format!("📁 {project}"))
                    .font(theme::label())
                    .color(t.muted)
                    .truncate(),
            );
        if has_dir {
            c = c.child(
                row()
                    .key("composer-folder-clear")
                    .role("button")
                    .label("解绑目录")
                    .focusable(true)
                    .size(16.0, 16.0)
                    .center()
                    .radius(4.0)
                    .hover(t.hover)
                    .on_press(|s: &mut AppState| s.clear_active_folder())
                    .child(text("✕").font(theme::label()).color(t.subtle).a11y_hidden()),
            );
        }
        c
    };
    let branch_label = format!(
        "⑂ {} {}",
        if s.git_branch.is_empty() {
            "未初始化 Git".to_string()
        } else {
            s.git_branch.clone()
        },
        if s.branch_menu_open { "▴" } else { "▾" }
    );
    // 输入区右下角吉祥物徽标：与品牌区同一枚「数智太极 · 东方天圆」金色图标。
    let mascot = logo_badge(26.0, t);
    row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(chip("🖥 本地环境".into(), t.surface, t.muted, Some(t.border)))
        .child(folder_chip)
        .child(
            chip(
                branch_label,
                if s.branch_menu_open { t.accent_soft } else { t.surface },
                if s.branch_menu_open { t.accent } else { t.muted },
                Some(if s.branch_menu_open {
                    t.accent.alpha(0.4)
                } else {
                    t.border
                }),
            )
            .key("composer-branch-chip")
            .role("button")
            .label("选择分支：点击切换当前工作区的 git 分支")
            .focusable(true)
            .hover(t.hover)
            .on_press(|s: &mut AppState| s.toggle_branch_menu()),
        )
        .child(
            chip(
                if s.isolate_branch { "☑ 隔离分支".into() } else { "☐ 隔离分支".into() },
                if s.isolate_branch { t.accent_soft } else { t.surface },
                if s.isolate_branch { t.accent } else { t.muted },
                Some(if s.isolate_branch { t.accent.alpha(0.3) } else { t.border }),
            )
            .key("isolate-branch")
            .role("switch")
            .label("隔离分支")
            .checked(s.isolate_branch)
            .focusable(true)
            .hover(t.hover)
            .on_press(|s: &mut AppState| s.toggle_isolate_branch()),
        )
        .child(
            row()
                .key("wish-mode")
                .role("switch")
                .label("许愿模式")
                .checked(s.wish_mode)
                .focusable(true)
                .h(28.0)
                .px(10.0)
                .center()
                .radius(8.0)
                .fill(if s.wish_mode { t.accent_soft } else { t.surface })
                .border(1.0, if s.wish_mode { t.accent } else { t.border })
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.toggle_wish_mode())
                .child(
                    text("✦ 许愿模式")
                        .font(theme::label())
                        .color(if s.wish_mode { t.accent } else { t.muted }),
                ),
        )
        .child(spacer())
        .child(mascot)
}

/// 「图片」按钮：调用系统文件对话框选择图片，加入待发送列表。
pub(super) fn image_button(t: &Palette) -> El {
    row()
        .key("attach-image")
        .role("button")
        .label("添加图片")
        .focusable(true)
        .h(32.0)
        .px(10.0)
        .center()
        .radius(8.0)
        .fill(t.surface)
        .border(1.0, t.border)
        .hover(t.hover)
        .on_press(|_: &mut AppState, tx: &mut Tx| {
            let options = FileDialogOptions {
                title: "选择图片".into(),
                ..Default::default()
            }
            .filter("图片", &["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
            tx.open_file(options, |s: &mut AppState, result, _| match result {
                Ok(Some(path)) => s.attach_image(&path.to_string_lossy()),
                Ok(None) => {}
                Err(e) => s.notice = Some(format!("打开图片选择框失败：{e}")),
            });
        })
        .child(
            text("图片")
                .font(theme::label())
                .color(t.muted)
                .a11y_hidden(),
        )
}

/// 输入框上方的待发送图片胶囊条（左键点击主体大图预览，点 × 同步移除行内胶囊）。
pub(super) fn pending_strip(s: &AppState, t: &Palette) -> El {
    let alive_pills: std::collections::HashSet<&str> = s.draft.pills().map(|(_, id)| id).collect();
    let mut strip = row().key("pending-images").w_full().gap(6.0).center_y();
    let mut display_num = 0usize;
    for (i, img) in s.pending_images.iter().enumerate() {
        if !alive_pills.contains(img.pill_id.as_str()) {
            continue;
        }
        display_num += 1;
        let mut thumb = el().size(18.0, 18.0).radius(4.0).fill(t.surface);
        if let Some(px) = &img.preview {
            thumb = thumb.pixels_fit(px, SurfaceFit::Fit);
        }
        let preview_btn = row()
            .key(format!("pending-img-{i}"))
            .role("button")
            .label(format!("预览图片 {}", img.name))
            .focusable(true)
            .gap(5.0)
            .center_y()
            .radius(999.0)
            .hover(t.hover)
            .on_press(move |s: &mut AppState| s.preview_pending_image(i))
            .child(thumb)
            .child(text(format!("#{display_num}")).font(theme::label()).color(t.accent))
            .child(
                text(img.name.clone())
                    .font(theme::label())
                    .color(t.text)
                    .max_w(130.0)
                    .truncate(),
            );
        let remove_btn = row()
            .key(format!("pending-remove-{i}"))
            .role("button")
            .label(format!("移除图片 {}", img.name))
            .focusable(true)
            .size(16.0, 16.0)
            .center()
            .radius(999.0)
            .hover(t.hover)
            .on_press(move |s: &mut AppState| s.remove_pending_image(i))
            .child(text("×").font(theme::label()).color(t.muted).a11y_hidden());
        strip = strip.child(
            row()
                .h(26.0)
                .px(8.0)
                .gap(6.0)
                .center_y()
                .radius(999.0)
                .fill(t.accent_soft)
                .border(1.0, t.accent.alpha(0.35))
                .child(preview_btn)
                .child(remove_btn),
        );
    }
    strip
}

pub(super) fn composer(s: &AppState, t: &Palette) -> El {
    let alive_pills: std::collections::HashSet<&str> = s.draft.pills().map(|(_, id)| id).collect();
    let has_pending_images = s
        .pending_images
        .iter()
        .any(|img| alive_pills.contains(img.pill_id.as_str()));
    let has_draft = !s.draft.text.trim().is_empty() || has_pending_images;
    let streaming = s
        .active_conv()
        .map(|c| s.stream_for_conv(&c.id).is_some())
        .unwrap_or(false);
    let model = s.effective_model();
    let model_short = model.rsplit('/').next().unwrap_or(model.as_str()).to_string();
    // 代码视图与对话栏同步放宽：输入卡、任务清单、审批卡、提示与页脚取消 800px 上限，左右 32px 内边距。
    let code_mode = s.view_mode == "code";

    let placeholder = if s.wish_mode {
        "许下愿望：说清目标与验收标准，Agent 会自己改、跑、修、验…"
    } else {
        "给尚搏发消息…（Enter 发送，Shift+Enter 换行，Ctrl+V 粘贴图片）"
    };
    let pill_thumbs: std::collections::HashMap<String, rune::Pixels> = s
        .pending_images
        .iter()
        .filter_map(|img| img.preview.clone().map(|px| (img.pill_id.clone(), px)))
        .collect();
    let pill_bg = t.accent_soft;
    let pill_fg = t.accent;
    let pill_ring = t.accent.alpha(0.45);
    let input = text_input(&s.draft, theme::body())
        .key("composer-input")
        .label("给尚搏发消息")
        .w_full()
        .fill(Color::TRANSPARENT)
        .color(t.text)
        .placeholder(placeholder, t.subtle)
        .pill_image(move |id| pill_thumbs.get(id).cloned())
        .pill_style(move |_id| {
            rune::PillStyle::new()
                .bg(pill_bg)
                .fg(pill_fg)
                .ring(pill_ring, 1.0)
                .radius(999.0)
                .pad_x(6.0)
                .margin_x(3.0)
        })
        .on_pill_press(|s: &mut AppState, id, _, _| {
            s.preview_pending_image_by_pill_id(id);
            true
        })
        .on_pill_secondary(|s: &mut AppState, id, _, _| {
            s.remove_pending_image_by_pill_id(id);
            true
        })
        .on_edit(|s: &mut AppState| &mut s.draft)
        // Ctrl+V：剪贴板里是图片（截图 / 复制的图片）→ 在光标处插入行内图片胶囊并同步加入待发送列表；
        // 纯文本仍走 rune 默认粘贴插入输入框。
        .on_input_paste(
            |s: &mut AppState, content: &rune::ClipboardContent, _tx: &mut Tx| -> bool {
                if let Some(img) = content.image() {
                    s.attach_pasted_image(img.png().to_vec());
                    return true;
                }
                false
            },
        )
        .on_submit(|s: &mut AppState, _tx: &mut Tx| s.send_draft());
    // 长文本内部滚动：auto_grow 把字段放进滚动视口，超过 max_lines 后视口内滚动且光标保持可见；
    // 外层 min_h/max_h 覆盖回原 bounds（56/160），短文本高度不变，长文本不再溢出压住底栏。
    let input = rune::auto_grow(input, 3, 7).min_h(56.0).max_h(160.0);

    let send_button = if streaming {
        // 生成中（对齐 Electron ComposerPanel）：保留「停止」按钮，同时给出「排队发送」——
        // 用户可以继续录入下一条并发送，消息会排在当前回合之后自动处理。
        let stop_btn = row()
            .key("send-btn")
            .role("button")
            .label("停止生成")
            .focusable(true)
            .h(32.0)
            .px(16.0)
            .center()
            .radius(8.0)
            .fill(t.warning)
            .hover(t.warning.alpha(0.85))
            .on_press(|s: &mut AppState| s.cancel_stream())
            .child(
                text("停止")
                    .font(theme::body_small())
                    .color(if s.dark {
                        t.accent_contrast
                    } else {
                        Color::WHITE
                    })
                    .a11y_hidden(),
            );
        let queue_btn = row()
            .key("queue-send-btn")
            .role("button")
            .label("排队发送")
            .focusable(true)
            .h(32.0)
            .px(14.0)
            .center()
            .radius(8.0)
            .fill(if has_draft { t.accent } else { t.surface })
            .border(1.0, if has_draft { t.accent } else { t.border })
            .hover(if has_draft { t.accent_hover } else { t.surface })
            .on_press(|s: &mut AppState| s.send_draft())
            .child(
                text(if has_draft { "排队发送 ⏎" } else { "排队发送" })
                    .font(theme::body_small())
                    .color(if has_draft {
                        t.accent_contrast
                    } else {
                        t.subtle
                    })
                    .a11y_hidden(),
            );
        row().gap(6.0).center_y().child(queue_btn).child(stop_btn)
    } else {
        row()
            .key("send-btn")
            .role("button")
            .label("发送")
            .focusable(true)
            .size(32.0, 32.0)
            .center()
            .radius(8.0)
            .fill(if has_draft { t.accent } else { t.surface })
            .border(1.0, if has_draft { t.accent } else { t.border })
            .hover(if has_draft { t.accent_hover } else { t.surface })
            .on_press(|s: &mut AppState| s.send_draft())
            .child(
                text("⏎")
                    .font(theme::body())
                    .color(if has_draft {
                        t.accent_contrast
                    } else {
                        t.subtle
                    })
                    .a11y_hidden(),
            )
    };

    // 模型上下文规格：优先取网关 `/models` 的真实返回（subq-savant-1.4 = 4194304 → 4M），
    // 没有缓存时才回落到 settings 的 `agent.contextBudgetTokens`。
    let ctx_budget = format_context_window(s.effective_context_window());

    let footer = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            chip(
                format!("🛡 {}", s.autonomy.label()),
                t.accent_soft,
                t.accent,
                Some(t.accent.alpha(0.3)),
            )
            .key("autonomy-chip")
            .role("button")
            .label("打开设置修改执行自治")
            .focusable(true)
            .hover(t.hover)
            .on_press(|s: &mut AppState| s.open_settings()),
        )
        .child(
            chip(
                if s.auto_approve { "● 自动同意".to_string() } else { "○ 自动同意".to_string() },
                if s.auto_approve { t.accent_soft } else { t.surface },
                if s.auto_approve { t.accent } else { t.muted },
                Some(if s.auto_approve { t.accent.alpha(0.4) } else { t.border }),
            )
            .key("auto-approve-chip")
            .role("switch")
            .label("自动同意常规审批（严格确认 / 智能自治下硬红线仍弹窗）")
            .checked(s.auto_approve)
            .focusable(true)
            .hover(t.hover)
            .on_press(|s: &mut AppState| s.toggle_auto_approve()),
        )
        .child(
            chip(
                format!(
                    "{model_short} · {ctx_budget} {}",
                    if s.model_menu_open { "▴" } else { "▾" }
                ),
                if s.model_menu_open { t.accent_soft } else { t.surface },
                if s.model_menu_open { t.accent } else { t.muted },
                Some(if s.model_menu_open { t.accent.alpha(0.4) } else { t.border }),
            )
            .key("open-settings")
            .role("button")
            .label("快速筛选并切换模型与供应商")
            .focusable(true)
            .hover(t.hover)
            .on_press(|s: &mut AppState| s.toggle_model_menu()),
        )
        .child(
            row()
                .key("composer-effort-chip")
                .role("button")
                .label("思考强度：点击调整（真实改变模型请求的推理强度）")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .center()
                .radius(6.0)
                .fill(if s.effort_menu_open { t.accent_soft } else { t.surface })
                .border(
                    1.0,
                    if s.effort_menu_open { t.accent.alpha(0.4) } else { t.border },
                )
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.toggle_effort_menu())
                .child(
                    text(format!(
                        "{} {}",
                        crate::effort::effort_label(&s.effort),
                        if s.effort_menu_open { "●" } else { "○" }
                    ))
                    .font(theme::label())
                    .color(if s.effort_menu_open { t.accent } else { t.muted }),
                ),
        )
        .child(image_button(t))
        .child(spacer())
        .child(send_button);

    let mut card = col()
        .key("composer")
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(10.0)
        .radius(14.0)
        .fill(t.card)
        .border(1.0, t.border);
    if !code_mode {
        card = card.max_w(CONTENT_MAX).self_center();
    }
    if has_pending_images {
        card = card.child(pending_strip(s, t));
    }
    card = card.child(composer_context_row(s, t));
    card = card.child(input).child(footer);

    let mut band = col()
        .w_full()
        .px(if code_mode { 32.0 } else { 24.0 })
        .py(12.0)
        .gap(6.0)
        .fill(t.bg);
    let active_conv_id = s.active_conv().map(|c| c.id.as_str()).unwrap_or("");
    let todos = tools::todo_items(active_conv_id);
    if !todos.is_empty() {
        band = band.child(todo_strip(&todos, t, code_mode, s.todo_expanded));
    }
    if !s.pending_approvals.is_empty() {
        let active_id = s.active_conv().map(|c| c.id.clone()).unwrap_or_default();
        for pending in &s.pending_approvals {
            if pending.conv_id == active_id {
                band = band.child(approval_card(pending, t, code_mode));
            }
        }
    }
    if s.model_menu_open {
        band = band.child(composer_model_menu(s, t, code_mode));
    }
    if s.effort_menu_open {
        band = band.child(effort_menu(s, t, code_mode));
    }
    if s.branch_menu_open {
        band = band.child(branch_menu(s, t, code_mode));
    }
    band = band.child(card);

    // 生成中的排队提示（对齐 Electron ComposerPanel 尾部提示行）。
    if streaming {
        let queued_count = s.queued_count();
        let hint = if queued_count > 0 {
            format!("还有 {queued_count} 条排队中，将依次自动发送")
        } else {
            "正在生成中，可继续录入下一条，发送后将自动排队".to_string()
        };
        let mut hint_col = col()
            .key("queue-hint")
            .w_full()
            .child(text(hint).font(theme::label()).color(t.subtle));
        if !code_mode {
            hint_col = hint_col.max_w(CONTENT_MAX).self_center();
        }
        band = band.child(hint_col);
    }

    if let Some(notice) = &s.notice {
        let mut notice_col = col().w_full().child(
            text(notice.clone())
                .font(theme::label())
                .color(t.accent)
                .wrap(),
        );
        if !code_mode {
            notice_col = notice_col.max_w(CONTENT_MAX).self_center();
        }
        band = band.child(notice_col);
    }
    let has_usable = s.demo || s.providers.iter().any(|p| p.enabled);
    let mut footer_col = col().w_full().px(2.0).child(
        text(if has_usable {
            "回答基于本机 Agent 工作区上下文生成"
        } else {
            "提示：请在设置中配置有效 API Key 以激活 Agent 能力"
        })
        .font(theme::label())
        .color(t.subtle)
        .truncate(),
    );
    if !code_mode {
        footer_col = footer_col.max_w(CONTENT_MAX).self_center();
    }
    band = band.child(footer_col);
    band
}

/// 输入区「分支选择」弹层：真实本地分支列表（打开面板时读 `git branch`），
/// 点选执行 `git switch` 切换当前工作区分支；当前分支标 ●，其余标 ○。
pub(super) fn branch_menu(s: &AppState, t: &Palette, code_mode: bool) -> El {
    let mut panel = col()
        .key("branch-menu")
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(8.0)
        .radius(12.0)
        .fill(t.card)
        .border(1.0, t.border);
    if !code_mode {
        panel = panel.max_w(CONTENT_MAX).self_center();
    }
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text("分支选择")
                .font(theme::section())
                .color(t.text),
        )
        .child(chip(
            format!(
                "当前：{}",
                if s.git_branch.is_empty() {
                    "未初始化 Git"
                } else {
                    s.git_branch.as_str()
                }
            ),
            t.accent_soft,
            t.accent,
            Some(t.accent.alpha(0.3)),
        ))
        .child(spacer())
        .child(
            row()
                .key("branch-menu-close")
                .role("button")
                .label("关闭分支选择面板")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .center()
                .radius(6.0)
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.branch_menu_open = false)
                .child(text("关闭").font(theme::label()).color(t.muted)),
        );
    panel = panel.child(head);
    if s.git_branches.is_empty() {
        panel = panel.child(
            text("未能读取分支列表：当前工作区不是 Git 仓库，或尚未绑定本地工程目录。")
                .font(theme::label())
                .color(t.subtle)
                .wrap(),
        );
    } else {
        let mut list = col().w_full().gap(2.0);
        for b in &s.git_branches {
            let selected = *b == s.git_branch;
            let name = b.clone();
            list = list.child(
                row()
                    .key(format!("branch-opt-{b}"))
                    .role("button")
                    .label(format!("切换到分支 {b}"))
                    .focusable(true)
                    .w_full()
                    .h(28.0)
                    .px(8.0)
                    .center_y()
                    .radius(6.0)
                    .fill(if selected { t.accent_soft } else { Color::TRANSPARENT })
                    .hover(t.hover)
                    .on_press(move |s: &mut AppState| s.select_branch(&name))
                    .child(
                        text(format!("{} {}", if selected { "●" } else { "○" }, b))
                            .font(theme::label())
                            .color(if selected { t.accent } else { t.text })
                            .truncate(),
                    ),
            );
        }
        panel = panel.child(list);
    }
    panel
}

/// 输入区「思考强度」弹层：5 档（极速/快速/标准/高/极限），点选写回 settings
/// `agent.effort`，并在后续模型请求里真实下发 reasoning_effort / reasoning.effort。
pub(super) fn effort_menu(s: &AppState, t: &Palette, code_mode: bool) -> El {
    let cur = crate::effort::normalize_effort(&s.effort);
    let mut panel = col()
        .key("effort-menu")
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(8.0)
        .radius(12.0)
        .fill(t.card)
        .border(1.0, t.border);
    if !code_mode {
        panel = panel.max_w(CONTENT_MAX).self_center();
    }
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text("思考强度")
                .font(theme::section())
                .color(t.text),
        )
        .child(chip(
            format!("当前：{}", crate::effort::effort_label(cur)),
            t.accent_soft,
            t.accent,
            Some(t.accent.alpha(0.3)),
        ))
        .child(spacer())
        .child(
            row()
                .key("effort-menu-close")
                .role("button")
                .label("关闭思考强度面板")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .center()
                .radius(6.0)
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.effort_menu_open = false)
                .child(text("关闭").font(theme::label()).color(t.muted)),
        );
    let mut options_row = row().w_full().gap(6.0);
    for (value, name, desc) in crate::effort::EFFORT_OPTIONS {
        let selected = cur == value;
        options_row = options_row.child(
            col()
                .key(format!("effort-opt-{value}"))
                .role("button")
                .label(format!("思考强度 {name}：{desc}"))
                .focusable(true)
                .grow(1.0)
                .min_w(0.0)
                .px(10.0)
                .py(7.0)
                .gap(2.0)
                .radius(8.0)
                .fill(if selected { t.accent_soft } else { t.surface })
                .border(
                    1.0,
                    if selected { t.accent.alpha(0.5) } else { t.border },
                )
                .hover(t.hover)
                .on_press(move |s: &mut AppState| s.set_effort(value))
                .child(
                    text(format!("{} {name}", if selected { "●" } else { "○" }))
                        .font(theme::label())
                        .color(if selected { t.accent } else { t.text }),
                )
                .child(
                    text(desc)
                        .font(theme::label())
                        .color(t.subtle)
                        .truncate(),
                ),
        );
    }
    panel
        .child(head)
        .child(options_row)
        .child(
            text("档位会随模型请求真实下发（reasoning_effort / reasoning.effort），并写回设置 agent.effort。")
                .font(theme::label())
                .color(t.subtle),
        )
}

/// 输入区「选择模型」可搜索筛选弹层：支持按模型名/供应商实时过滤、回车选中首项，并保留「完整设置」入口。
pub(super) fn composer_model_menu(s: &AppState, t: &Palette, code_mode: bool) -> El {
    let cur_pid = s.effective_provider_id();
    let cur_model = s.effective_model();
    let cur_short = cur_model.rsplit('/').next().unwrap_or(cur_model.as_str());
    let total_models: usize = s
        .providers
        .iter()
        .filter(|p| p.enabled)
        .map(|p| {
            p.models
                .iter()
                .filter(|m| crate::providers::is_visible(&s.provider_hidden, &p.id, m))
                .count()
        })
        .sum();
    let matches = s.filtered_composer_models();
    let filter_active = !s.model_menu_filter.text.trim().is_empty();

    let mut panel = col()
        .key("composer-model-menu")
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(8.0)
        .radius(12.0)
        .fill(t.card)
        .border(1.0, t.border);
    if !code_mode {
        panel = panel.max_w(CONTENT_MAX).self_center();
    }

    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text("选择模型").font(theme::section()).color(t.text))
        .child(chip(
            format!("当前：{cur_short}"),
            t.accent_soft,
            t.accent,
            Some(t.accent.alpha(0.3)),
        ))
        .child(spacer())
        .child(
            row()
                .key("model-menu-open-settings")
                .role("button")
                .label("打开完整供应商与模型设置")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .center()
                .radius(6.0)
                .fill(t.surface)
                .border(1.0, t.border)
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.open_settings())
                .child(text("完整设置").font(theme::label()).color(t.muted)),
        )
        .child(
            row()
                .key("model-menu-close")
                .role("button")
                .label("关闭模型选择面板")
                .focusable(true)
                .h(24.0)
                .px(8.0)
                .center()
                .radius(6.0)
                .hover(t.hover)
                .on_press(|s: &mut AppState| s.model_menu_open = false)
                .child(text("关闭").font(theme::label()).color(t.muted)),
        );

    let search_input = text_input(&s.model_menu_filter, theme::body_small())
        .key("model-menu-search")
        .label("搜索筛选模型")
        .single_line()
        .grow(1.0)
        .h(32.0)
        .px(10.0)
        .radius(8.0)
        .fill(t.bg)
        .border(1.0, t.border)
        .color(t.text)
        .placeholder(
            format!("输入模型名或供应商筛选（共 {total_models} 个，回车选中首项）…"),
            t.subtle,
        )
        .on_edit(|s: &mut AppState| &mut s.model_menu_filter)
        .on_submit(|s: &mut AppState, _tx: &mut Tx| s.select_first_filtered_model());
    let mut search_row = row().w_full().gap(6.0).center_y().child(search_input);
    if filter_active {
        search_row = search_row
            .child(chip(
                format!("{} / {}", matches.len(), total_models),
                t.accent_soft,
                t.accent,
                Some(t.accent.alpha(0.3)),
            ))
            .child(
                row()
                    .key("model-menu-search-clear")
                    .role("button")
                    .label("清空模型筛选词")
                    .focusable(true)
                    .h(26.0)
                    .px(8.0)
                    .center()
                    .radius(6.0)
                    .fill(t.surface)
                    .border(1.0, t.border)
                    .hover(t.hover)
                    .on_press(|s: &mut AppState| s.model_menu_filter.clear())
                    .child(text("清空").font(theme::label()).color(t.muted)),
            );
    }

    let mut list = col().w_full().gap(2.0);
    if total_models == 0 {
        list = list.child(
            text("没有已启用的供应商模型，可点右上角「完整设置」配置。")
                .font(theme::body_small())
                .color(t.subtle)
                .px(8.0)
                .py(8.0),
        );
    } else if matches.is_empty() {
        list = list.child(
            text(format!(
                "没有匹配「{}」的模型，换个关键词试试",
                s.model_menu_filter.text.trim()
            ))
            .font(theme::body_small())
            .color(t.subtle)
            .px(8.0)
            .py(8.0),
        );
    } else {
        for (pid, pname, model) in matches.into_iter().take(150) {
            let selected = pid == cur_pid && model == cur_model;
            let ctx_tag = s
                .model_meta_for(&pid, &model)
                .filter(|meta| meta.context_window > 0)
                .map(|meta| format_context_window(meta.context_window));
            let pid_click = pid.clone();
            let model_click = model.clone();
            let mut item = row()
                .key(format!("composer-model-opt-{pid}-{model}"))
                .role("button")
                .label(format!("选择模型 {pname} · {model}"))
                .focusable(true)
                .w_full()
                .h(32.0)
                .px(10.0)
                .gap(8.0)
                .center_y()
                .radius(8.0)
                .fill(if selected { t.accent_soft } else { Color::TRANSPARENT })
                .hover(t.hover)
                .on_press(move |s: &mut AppState| {
                    s.select_provider_model(&pid_click, &model_click);
                })
                .child(
                    text(if selected { "●" } else { "○" })
                        .font(theme::label())
                        .color(if selected { t.accent } else { t.subtle })
                        .a11y_hidden(),
                )
                .child(
                    text(model)
                        .font(theme::body_small())
                        .color(if selected { t.accent } else { t.text })
                        .truncate()
                        .grow(1.0),
                );
            if let Some(ctx) = ctx_tag {
                item = item.child(chip(ctx, t.surface, t.muted, Some(t.border)));
            }
            item = item.child(chip(pname, t.surface, t.subtle, Some(t.border)));
            list = list.child(item);
        }
    }

    panel
        .child(head)
        .child(search_row)
        .child(
            col()
                .w_full()
                .max_h(260.0)
                .scroll(ScrollSpec::default())
                .child(list),
        )
}

pub(super) fn file_view_button(t: &Palette, compact: bool) -> El {
    let mut b = row()
        .key("file-view-btn")
        .role("button")
        .label("变更 / 回滚：查看工作区文件与 git 改动")
        .focusable(true)
        .h(30.0)
        .px(if compact { 0.0 } else { 10.0 })
        .center()
        .radius(8.0)
        .fill(t.card)
        .border(1.0, t.border)
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.open_file_view())
        .child(
            text(if compact { "⑂" } else { "变更 / 回滚" })
                .font(if compact { theme::body_small() } else { theme::label() })
                .color(t.muted),
        );
    if compact {
        b = b.w(30.0);
    }
    b
}

pub(super) fn export_button(t: &Palette, compact: bool) -> El {
    let mut b = row()
        .key("export-btn")
        .role("button")
        .label("导出当前会话为 Markdown")
        .focusable(true)
        .h(30.0)
        .px(if compact { 0.0 } else { 10.0 })
        .center()
        .radius(8.0)
        .fill(t.card)
        .border(1.0, t.border)
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.export_conversation())
        .child(
            text(if compact { "⤓" } else { "导出" })
                .font(if compact { theme::body_small() } else { theme::label() })
                .color(t.muted),
        );
    if compact {
        b = b.w(30.0);
    }
    b
}

pub(super) fn workbench_button(s: &AppState, t: &Palette, compact: bool) -> El {
    let active = s.workbench_open && !s.workbench_collapsed;
    let artifact_count = s.wb_artifacts().len();
    let mut btn = row()
        .key("workbench-toggle")
        .role("button")
        .label("打开或折叠工作台侧边栏")
        .focusable(true)
        .h(30.0)
        .px(if compact { 0.0 } else { 10.0 })
        .gap(4.0)
        .center_y()
        .radius(8.0)
        .fill(if active { t.accent_soft } else { t.card })
        .border(1.0, if active { t.accent.alpha(0.35) } else { t.border })
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.toggle_workbench())
        .child(
            text(if compact { "▤" } else { "▤ 工作台" })
                .font(if compact { theme::body_small() } else { theme::label() })
                .color(if active { t.accent } else { t.muted }),
        );
    if compact {
        btn = btn.w(30.0);
    } else if artifact_count > 0 {
        btn = btn.child(chip(artifact_count.to_string(), t.accent, t.accent_contrast, None));
    }
    btn
}

pub(super) fn todo_strip(items: &[tools::TodoItem], t: &Palette, code_mode: bool, expanded: bool) -> El {
    let done = items.iter().filter(|i| i.status == "completed").count();
    let total = items.len();
    let in_progress = items.iter().find(|i| i.status == "in_progress").cloned();
    let mut strip = col()
        .key("todo-strip")
        .w_full()
        .gap(4.0)
        .px(14.0)
        .py(if expanded { 10.0 } else { 7.0 })
        .radius(12.0)
        .fill(t.card)
        .border(1.0, t.border);
    if !code_mode {
        strip = strip.max_w(CONTENT_MAX).self_center();
    }
    // 标题行可点击折叠 / 展开（默认折叠：只留一行摘要，不长期占着输入区上方的大块空间）。
    let mut head = row()
        .key("todo-toggle")
        .role("button")
        .label(if expanded {
            "收起任务清单"
        } else {
            "展开任务清单"
        })
        .focusable(true)
        .w_full()
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .hover(t.hover)
        .on_press(|s: &mut AppState| s.toggle_todo_expanded())
        .child(
            text(if expanded { "▾" } else { "▸" })
                .font(theme::label())
                .color(t.subtle)
                .a11y_hidden(),
        )
        .child(
            text(format!("任务清单 · {done}/{total} 完成"))
                .font(theme::label())
                .color(t.muted),
        );
    if let Some(cur) = &in_progress {
        head = head.child(
            text(format!("● 进行中：{}", cur.content))
                .font(theme::label())
                .color(t.accent)
                .truncate()
                .grow(1.0),
        );
    } else if done == total && total > 0 {
        head = head.child(
            text("✓ 全部完成".to_string())
                .font(theme::label())
                .color(t.accent),
        );
    } else {
        head = head.child(spacer());
    }
    head = head.child(
        text(if expanded { "收起" } else { "展开" }.to_string())
            .font(theme::label())
            .color(t.subtle),
    );
    strip = strip.child(head);
    if !expanded {
        return strip;
    }
    let mut items_col = col().key("todo-items").w_full().gap(4.0);
    for item in items {
        let (mark, color) = match item.status.as_str() {
            "completed" => ("✓", t.accent),
            "in_progress" => ("●", t.warning),
            _ => ("○", t.subtle),
        };
        items_col = items_col.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(mark).font(theme::body_small()).color(color))
                .child(
                    text(item.content.clone())
                        .font(theme::body_small())
                        .color(if item.status == "completed" {
                            t.subtle
                        } else {
                            t.text
                        })
                        .truncate()
                        .grow(1.0),
                ),
        );
    }
    strip.child(items_col)
}
