use super::*;

impl AppState {
    /// 打开「文件与改动」页：读取工作区文件、git 状态与 diff 摘要、首个文件预览。
    pub fn open_file_view(&mut self) {
        self.settings_open = false;
        self.file_view_open = true;
        self.refresh_file_view();
    }

    pub fn close_file_view(&mut self) {
        self.file_view_open = false;
    }

    /// 打开 / 折叠右侧「工作台」侧边栏（关闭状态点一下 = 打开；已打开再点 = 折叠/展开细条）。
    pub fn toggle_workbench(&mut self) {
        if self.workbench_open {
            self.workbench_collapsed = !self.workbench_collapsed;
        } else {
            self.workbench_open = true;
            self.workbench_collapsed = false;
        }
    }

    /// 把工作台折叠成 40px 细条（只留展开按钮）。
    pub fn collapse_workbench(&mut self) {
        self.workbench_collapsed = true;
    }

    /// 展开被折叠的工作台细条。
    pub fn expand_workbench(&mut self) {
        self.workbench_open = true;
        self.workbench_collapsed = false;
    }

    /// 关闭工作台侧边栏（同时按 Electron `viewer.close()` 语义释放除新建标签页外的其它标签）。
    pub fn close_workbench(&mut self) {
        self.wb_close_all();
    }

    /// 翻转输入区「● 自动同意」开关（settings `agent.autoApproveSoft`）。
    pub fn toggle_auto_approve(&mut self) {
        let next = !self.auto_approve;
        if !self.demo
            && let Err(e) = data::save_setting("agent.autoApproveSoft", if next { "true" } else { "false" }) {
                self.notice = Some(format!("保存设置失败：{e}"));
                return;
            }
        self.auto_approve = next;
        self.flags.insert("agent.autoApproveSoft".into(), next);
        self.notice = Some(if next {
            "已开启自动同意常规审批（删 .git、删库、格式化磁盘等硬红线仍会弹窗）。".into()
        } else {
            "已关闭自动同意：普通审批恢复逐次确认（硬红线始终弹窗）。".into()
        });
    }

    /// 打开设置页并切到指定分页（侧栏菜单 / 提示词定制 / Token 用量快捷入口）。
    pub fn open_settings_tab(&mut self, tab: SettingsTab) {
        self.open_settings();
        self.more_menu_open = false;
        self.user_menu_open = false;
        self.set_settings_tab(tab);
    }

    /// 顶栏「会话级模型绑定」：为当前会话单独绑定 provider / model，或跟随全局模型（None）。
    pub fn set_session_model(&mut self, choice: Option<(String, String)>) {
        let Some(cid) = self.active_conv().map(|c| c.id.clone()) else {
            return;
        };
        let (pid, model) = match &choice {
            Some((p, m)) => (p.clone(), m.clone()),
            None => (String::new(), String::new()),
        };
        if !self.demo
            && let Err(e) = data::set_conversation_model(&cid, &pid, &model) {
                self.notice = Some(format!("保存会话模型失败：{e}"));
                return;
            }
        if let Some(conv) = self.active_conv_mut() {
            conv.provider_id = pid;
            conv.model = model;
        }
        self.session_model_menu_open = false;
        self.effort_menu_open = false;
        self.model_menu_open = false;
        self.branch_menu_open = false;
        self.notice = Some(match choice {
            Some((p, m)) => {
                let name = self
                    .providers
                    .iter()
                    .find(|x| x.id == p)
                    .map(|x| x.name.clone())
                    .unwrap_or(p);
                format!("当前会话已绑定模型：{name} · {m}")
            }
            None => "当前会话已恢复跟随全局模型".into(),
        });
    }

    /// 输入区「思考强度」：切换档位并写回 settings `agent.effort`（与 Electron 同键，
    /// 当前回合与下一回合的模型请求都会按档位真实下发 reasoning_effort）。
    pub fn set_effort(&mut self, level: &str) {
        let normalized = crate::effort::normalize_effort(level);
        if !self.demo
            && let Err(e) = data::save_setting("agent.effort", normalized) {
                self.notice = Some(format!("保存思考强度失败：{e}"));
                return;
            }
        self.effort = normalized.to_string();
        self.effort_menu_open = false;
        self.notice = Some(format!(
            "思考强度已切换为「{}」：{}（下一次请求生效）",
            crate::effort::effort_label(normalized),
            crate::effort::effort_desc(normalized)
        ));
    }

    /// 切换「思考强度」弹出面板（与其他弹层互斥，避免叠在一起）。
    pub fn toggle_effort_menu(&mut self) {
        self.effort_menu_open = !self.effort_menu_open;
        if self.effort_menu_open {
            self.session_model_menu_open = false;
            self.model_menu_open = false;
            self.branch_menu_open = false;
        }
    }

    /// 切换输入区「选择模型」可筛选弹出面板（与其他弹层互斥，打开时清空上次筛选词）。
    pub fn toggle_model_menu(&mut self) {
        self.model_menu_open = !self.model_menu_open;
        if self.model_menu_open {
            self.effort_menu_open = false;
            self.session_model_menu_open = false;
            self.branch_menu_open = false;
            self.model_menu_filter.clear();
        }
    }

    /// 切换输入区分支选择面板（与其他弹层互斥，打开时实时读取真实本地分支列表）。
    pub fn toggle_branch_menu(&mut self) {
        self.branch_menu_open = !self.branch_menu_open;
        if self.branch_menu_open {
            self.session_model_menu_open = false;
            self.effort_menu_open = false;
            self.model_menu_open = false;
            let wd = self
                .active_conv()
                .map(|c| c.working_dir.clone())
                .unwrap_or_default();
            self.git_branches = crate::git_diff::list_branches(&wd);
        }
    }

    /// 切换当前工作区到指定本地分支（`git switch`）：成功后刷新分支显示并收起面板；
    /// 工作区有未提交冲突时保留面板并提示 git 错误原文，当前分支不变。
    pub fn select_branch(&mut self, branch: &str) {
        let wd = self
            .active_conv()
            .map(|c| c.working_dir.clone())
            .unwrap_or_default();
        if wd.trim().is_empty() {
            self.branch_menu_open = false;
            self.notice = Some("当前会话尚未绑定本地工程目录，无法切换分支。".into());
            return;
        }
        if branch == self.git_branch {
            self.branch_menu_open = false;
            self.notice = Some(format!("已在分支「{branch}」上。"));
            return;
        }
        match crate::git_diff::switch_branch(&wd, branch) {
            Ok(_) => {
                self.branch_menu_open = false;
                self.refresh_git_branch();
                self.notice = Some(format!("已切换到分支「{}」。", self.git_branch));
            }
            Err(e) => {
                self.notice = Some(format!("切换分支失败：{e}"));
            }
        }
    }

    /// 按筛选词枚举所有已启用供应商下的可见模型（支持空格多关键词，匹配供应商名/ID 或模型名）。
    pub fn filtered_composer_models(&self) -> Vec<(String, String, String)> {
        let terms: Vec<String> = self
            .model_menu_filter
            .text
            .split_whitespace()
            .map(|w| w.to_lowercase())
            .collect();
        let mut out = Vec::new();
        for p in self.providers.iter().filter(|p| p.enabled) {
            for m in &p.models {
                if !crate::providers::is_visible(&self.provider_hidden, &p.id, m) {
                    continue;
                }
                if !terms.is_empty() {
                    let hay = format!("{} {} {}", p.name, p.id, m).to_lowercase();
                    if !terms.iter().all(|w| hay.contains(w.as_str())) {
                        continue;
                    }
                }
                out.push((p.id.clone(), p.name.clone(), m.clone()));
            }
        }
        out
    }

    /// 从输入区模型弹层直接切换到指定「供应商 + 模型」，同步全局设置与当前会话并收起弹层。
    pub fn select_provider_model(&mut self, provider_id: &str, model: &str) {
        let prev_pid = self.provider_id.clone();
        let prev_model = self.model.clone();
        self.provider_id = provider_id.to_string();
        self.model = model.to_string();
        if !self.apply_selection() {
            self.provider_id = prev_pid;
            self.model = prev_model;
            return;
        }
        if self.demo {
            let pid = self.provider_id.clone();
            let m = self.model.clone();
            if let Some(conv) = self.active_conv_mut() {
                conv.provider_id = pid;
                conv.model = m;
            }
        }
        self.model_menu_open = false;
        self.model_menu_filter.clear();
    }

    /// 在模型筛选框按回车：直接选中当前筛选结果的第一项。
    pub fn select_first_filtered_model(&mut self) {
        if let Some((pid, _, model)) = self.filtered_composer_models().into_iter().next() {
            self.select_provider_model(&pid, &model);
        }
    }

    /// 后台刷新模型规格缓存后重新读取（供启动线程 / 拉取模型回调调用）。
    pub fn reload_model_meta(&mut self) {
        if !self.demo {
            self.model_meta = crate::providers::load_model_meta();
        }
    }

    /// 查找当前模型对应的网关规格：先按 `providerId::model` 精确匹配，再按模型名跨供应商匹配。
    pub fn model_meta_for(
        &self,
        provider_id: &str,
        model: &str,
    ) -> Option<&crate::providers::ModelMeta> {
        if !provider_id.is_empty()
            && let Some(meta) = self.model_meta.get(&format!("{provider_id}::{model}")) {
                return Some(meta);
            }
        self.model_meta
            .iter()
            .find(|(key, _)| {
                key.split_once("::")
                    .map(|(_, mid)| mid == model)
                    .unwrap_or(false)
            })
            .map(|(_, meta)| meta)
    }

    /// 当前生效模型的上下文窗口（tokens）：优先网关 `/models` 返回的真实规格
    /// （如 `subq/subq-savant-1.4` = 4194304 = 4M），没有缓存时回落到 settings 的
    /// `agent.contextBudgetTokens`。
    pub fn effective_context_window(&self) -> i64 {
        let model = self.effective_model();
        let provider_id = self.effective_provider_id();
        if let Some(meta) = self.model_meta_for(&provider_id, &model)
            && meta.context_window > 0 {
                return meta.context_window;
            }
        self.context_budget.max(0)
    }

    /// 在指定工作目录下新建会话（侧栏项目行 `+` / 「打开并绑定本地工程…」）。
    pub fn new_conversation_in_dir(&mut self, dir: &str) {
        let dir = dir.trim().to_string();
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        if !self.demo
            && let Err(e) = data::create_conversation(&id, "新对话", &dir, "") {
                self.notice = Some(format!("新建会话失败：{e}"));
                return;
            }
        self.convs.insert(
            0,
            Conversation {
                id: id.clone(),
                title: "新对话".into(),
                working_dir: dir.clone(),
                mode: String::new(),
                provider_id: String::new(),
                model: String::new(),
                updated_at: now,
            },
        );
        self.messages.insert(id.clone(), Vec::new());
        self.loaded_convs.insert(id.clone());
        self.total_convs += 1;
        self.active_conv_id = Some(id.clone());
        self.record_nav(&id);
        self.expanded_project = Some(project_group_key(&dir));
        self.settings_open = false;
        self.file_view_open = false;
        self.more_menu_open = false;
        // 演示模式（无头测试/快照）不清全局待办，避免并行测试互相清空任务清单。
        if !self.demo {
            tools::clear_todos(&id);
        }
        self.refresh_git_branch();
        self.refresh_active_branch_info();
        self.wb_on_conversation_change();
        self.notice = Some(format!("已新建对话 · {}", project_name(&dir)));
    }

    /// 把当前会话绑定到选中的本地工程目录（Electron 输入区 📁 目录徽标点击行为）。
    pub fn bind_folder_to_active(&mut self, dir: &str) {
        let dir = dir.trim().to_string();
        if dir.is_empty() {
            return;
        }
        let Some(cid) = self.active_conv().map(|c| c.id.clone()) else {
            return;
        };
        if !self.demo {
            match data::open_rw() {
                Ok(conn) => {
                    if let Err(e) = conn.execute(
                        "UPDATE conversations SET working_dir = ?1 WHERE id = ?2",
                        rusqlite::params![dir, cid],
                    ) {
                        self.notice = Some(format!("保存工作目录失败：{e}"));
                        return;
                    }
                }
                Err(e) => {
                    self.notice = Some(format!("打开数据库失败：{e}"));
                    return;
                }
            }
        }
        if let Some(conv) = self.active_conv_mut() {
            conv.working_dir = dir.clone();
        }
        self.expanded_project = Some(project_group_key(&dir));
        self.refresh_git_branch();
        self.wb_on_conversation_change();
        self.notice = Some(format!("已绑定工作目录：{dir}"));
    }

    /// 解绑当前会话的工作目录（输入区目录徽标上的 ✕）。
    pub fn clear_active_folder(&mut self) {
        let Some(cid) = self.active_conv().map(|c| c.id.clone()) else {
            return;
        };
        if !self.demo {
            match data::open_rw() {
                Ok(conn) => {
                    if let Err(e) = conn.execute(
                        "UPDATE conversations SET working_dir = NULL WHERE id = ?1",
                        rusqlite::params![cid],
                    ) {
                        self.notice = Some(format!("解绑工作目录失败：{e}"));
                        return;
                    }
                }
                Err(e) => {
                    self.notice = Some(format!("打开数据库失败：{e}"));
                    return;
                }
            }
        }
        if let Some(conv) = self.active_conv_mut() {
            conv.working_dir.clear();
        }
        self.expanded_project = Some(project_group_key(""));
        self.refresh_git_branch();
        self.wb_on_conversation_change();
        self.notice = Some("已解绑工作目录".into());
    }

    pub fn refresh_file_view(&mut self) {
        self.file_view_gen = self.file_view_gen.wrapping_add(1);
        let req_gen = self.file_view_gen;
        self.file_view_files.clear();
        self.file_view_path = None;
        self.file_view_content.clear();
        let wd = match self.active_conv() {
            Some(c) if !c.working_dir.trim().is_empty() => c.working_dir.clone(),
            _ => return,
        };
        self.refresh_git_diff();
        if let Some(handle) = self.app_handle.clone() {
            let spawned = rune::task::spawn("refresh-file-view", move || {
                let files = tools::list_workspace_files(&wd, 300);
                let first_preview = files.first().map(|rel| {
                    let path = std::path::Path::new(&wd).join(rel);
                    (rel.clone(), read_text_preview(&path, 20_000))
                });
                handle.update(move |s: &mut AppState, _| {
                    if s.file_view_gen != req_gen {
                        return;
                    }
                    s.file_view_files = files;
                    if let Some((rel, content)) = first_preview {
                        s.file_view_path = Some(rel);
                        s.file_view_content = content;
                    }
                });
            });
            if let Err(e) = spawned {
                self.notice = Some(format!("启动文件列表读取失败：{e}"));
            }
        } else {
            self.file_view_files = tools::list_workspace_files(&wd, 300);
            if let Some(first) = self.file_view_files.first().cloned() {
                self.select_file_view(&first);
            }
        }
    }

    /// 重新读取工作区 Git 变更快照（真实窗口走后台线程 + 版本号防竞态，无句柄时同步执行）。
    pub fn refresh_git_diff(&mut self) {
        self.git_diff_gen = self.git_diff_gen.wrapping_add(1);
        let req_gen = self.git_diff_gen;
        let wd = self
            .active_conv()
            .map(|c| c.working_dir.trim().to_string())
            .unwrap_or_default();
        if let Some(handle) = self.app_handle.clone() {
            let spawned = rune::task::spawn("refresh-git-diff", move || {
                let diff = crate::git_diff::get_workspace_diff(
                    &wd,
                    crate::git_diff::DEFAULT_MAX_PATCH_BYTES,
                );
                handle.update(move |s: &mut AppState, _| {
                    if s.git_diff_gen != req_gen {
                        return;
                    }
                    s.git_diff = diff;
                    let present: HashSet<String> =
                        s.git_diff.files.iter().map(|f| f.path.clone()).collect();
                    s.git_selected.retain(|p| present.contains(p));
                    s.git_confirm_rollback = false;
                });
            });
            if let Err(e) = spawned {
                self.notice = Some(format!("启动 Git 变更读取失败：{e}"));
            }
        } else {
            self.git_diff =
                crate::git_diff::get_workspace_diff(&wd, crate::git_diff::DEFAULT_MAX_PATCH_BYTES);
            let present: HashSet<String> =
                self.git_diff.files.iter().map(|f| f.path.clone()).collect();
            self.git_selected.retain(|p| present.contains(p));
            self.git_confirm_rollback = false;
        }
    }

    /// 勾选 / 取消勾选一个待回滚文件。
    pub fn toggle_git_file(&mut self, path: &str) {
        if !self.git_selected.remove(path) {
            self.git_selected.insert(path.to_string());
        }
        self.git_confirm_rollback = false;
    }

    /// 全选 / 取消全选变更文件。
    pub fn toggle_git_all(&mut self) {
        let all: Vec<String> = self.git_diff.files.iter().map(|f| f.path.clone()).collect();
        if self.git_selected.len() == all.len() && all.iter().all(|p| self.git_selected.contains(p)) {
            self.git_selected.clear();
        } else {
            self.git_selected = all.into_iter().collect();
        }
        self.git_confirm_rollback = false;
    }

    /// 「允许删除选中的未跟踪文件」开关。
    pub fn toggle_git_include_untracked(&mut self) {
        self.git_include_untracked = !self.git_include_untracked;
        self.git_confirm_rollback = false;
    }

    /// 展开 / 收起一条消息里的工具卡片结果（默认全部折叠）。
    pub fn toggle_tool_expanded(&mut self, key: &str) {
        if !self.expanded_tools.remove(key) {
            self.expanded_tools.insert(key.to_string());
        }
    }

    /// 展开 / 收起一条消息的执行过程时间线卡片（流式运行中默认展开，完成后默认收起）。
    pub fn toggle_process_expanded(&mut self, message_id: &str, currently_expanded: bool) {
        self.process_expanded
            .insert(message_id.to_string(), !currently_expanded);
    }

    pub fn cancel_git_rollback_confirm(&mut self) {
        self.git_confirm_rollback = false;
    }

    /// 「安全回滚选中」：第一次点击进入二次确认，第二次点击后台执行
    /// （`git stash create` 备份 SHA → `git checkout -- <paths>` → 可选删除显式列出的未跟踪文件）。
    pub fn request_git_rollback(&mut self) {
        if self.git_selected.is_empty() {
            self.notice = Some("请先勾选要回滚的文件".into());
            return;
        }
        if !self.git_confirm_rollback {
            self.git_confirm_rollback = true;
            return;
        }
        let wd = self
            .active_conv()
            .map(|c| c.working_dir.trim().to_string())
            .unwrap_or_default();
        let files: Vec<String> = self
            .git_diff
            .files
            .iter()
            .filter(|f| self.git_selected.contains(&f.path))
            .map(|f| f.path.clone())
            .collect();
        let include_untracked = self.git_include_untracked;
        self.git_confirm_rollback = false;
        self.git_backup_copied = false;
        self.git_rollback_gen = self.git_rollback_gen.wrapping_add(1);
        let req_gen = self.git_rollback_gen;
        if let Some(handle) = self.app_handle.clone() {
            self.notice = Some("正在备份并回滚选中文件…".into());
            let spawned = rune::task::spawn("git-rollback", move || {
                let result =
                    crate::git_diff::rollback_workspace_files(&wd, &files, include_untracked, true);
                handle.update(move |s: &mut AppState, _| {
                    if s.git_rollback_gen != req_gen {
                        return;
                    }
                    if let Some(err) = result.error.clone() {
                        s.notice = Some(err);
                    } else {
                        s.notice = None;
                    }
                    s.git_rollback_result = Some(result);
                    s.git_selected.clear();
                    s.refresh_git_diff();
                    s.refresh_git_branch();
                });
            });
            if let Err(e) = spawned {
                self.notice = Some(format!("启动回滚任务失败：{e}"));
            }
        } else {
            let result =
                crate::git_diff::rollback_workspace_files(&wd, &files, include_untracked, true);
            if let Some(err) = result.error.clone() {
                self.notice = Some(err);
            }
            self.git_rollback_result = Some(result);
            self.git_selected.clear();
            self.refresh_git_diff();
            self.refresh_git_branch();
        }
    }

    pub fn select_file_view(&mut self, rel: &str) {
        let Some(conv) = self.active_conv() else {
            return;
        };
        let wd = conv.working_dir.clone();
        if wd.trim().is_empty() {
            return;
        }
        let path = std::path::Path::new(&wd).join(rel);
        self.file_view_path = Some(rel.to_string());
        self.file_view_content = read_text_preview(&path, 20_000);
    }

    /// 设置页里选择一个 Provider：同步全局设置并应用到当前会话。
    pub fn select_provider(&mut self, provider_id: &str) {
        let prev_pid = self.provider_id.clone();
        let prev_model = self.model.clone();
        self.provider_id = provider_id.to_string();
        // 切换供应商后清空模型搜索词，避免上一家的关键字把新供应商的模型全筛掉。
        self.model_filter = TextEdit::new("");
        if let Some(p) = self.providers.iter().find(|p| p.id == provider_id) {
            let visible_cur = p.models.iter().any(|m| {
                m == &self.model && crate::providers::is_visible(&self.provider_hidden, provider_id, m)
            });
            if !visible_cur
                && let Some(first_vis) = p
                    .models
                    .iter()
                    .find(|m| crate::providers::is_visible(&self.provider_hidden, provider_id, m))
                    .or_else(|| p.models.first())
                {
                    self.model = first_vis.clone();
                }
        }
        if !self.apply_selection() {
            self.provider_id = prev_pid;
            self.model = prev_model;
        }
    }

    /// 设置页「常规」模型列表按搜索词筛选（同时过滤 `chat.hiddenModels` 中已隐藏的模型）。
    pub fn filtered_models<'a>(&self, provider_id: &str, models: &'a [String]) -> Vec<&'a str> {
        let terms: Vec<String> = self
            .model_filter
            .text
            .split_whitespace()
            .map(|w| w.to_lowercase())
            .collect();
        models
            .iter()
            .filter(|m| crate::providers::is_visible(&self.provider_hidden, provider_id, m))
            .filter(|m| {
                if terms.is_empty() {
                    return true;
                }
                let lower = m.to_lowercase();
                terms.iter().all(|w| lower.contains(w.as_str()))
            })
            .map(String::as_str)
            .collect()
    }

    /// 设置页里选择一个模型：同步全局设置并应用到当前会话。
    pub fn select_model(&mut self, model: &str) {
        let prev_model = self.model.clone();
        self.model = model.to_string();
        if !self.apply_selection() {
            self.model = prev_model;
        }
    }

    fn apply_selection(&mut self) -> bool {
        if self.demo {
            return true;
        }
        if let Err(e) = data::save_setting("chat.providerId", &self.provider_id)
            .and_then(|_| data::save_setting("chat.model", &self.model))
        {
            self.notice = Some(format!("保存模型设置失败：{e}"));
            return false;
        }
        if let Some(cid) = self.active_conv().map(|c| c.id.clone()) {
            if let Err(e) = data::set_conversation_model(&cid, &self.provider_id, &self.model) {
                self.notice = Some(format!("保存当前会话模型失败：{e}"));
                return false;
            }
            let pid = self.provider_id.clone();
            let model = self.model.clone();
            if let Some(conv) = self.active_conv_mut() {
                conv.provider_id = pid;
                conv.model = model;
            }
        }
        self.notice = Some(format!("已切换模型：{}", self.model));
        true
    }

    /// 新建会话：真实库模式直接写入 conversations / conversation_state。
    pub fn new_conversation(&mut self) {
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        if !self.demo
            && let Err(e) = data::create_conversation(&id, "新对话", "", "") {
                self.notice = Some(format!("新建会话失败：{e}"));
                return;
            }
        self.convs.insert(
            0,
            Conversation {
                id: id.clone(),
                title: "新对话".into(),
                working_dir: String::new(),
                mode: String::new(),
                provider_id: String::new(),
                model: String::new(),
                updated_at: now,
            },
        );
        self.messages.insert(id.clone(), Vec::new());
        self.loaded_convs.insert(id.clone());
        self.total_convs += 1;
        self.active_conv_id = Some(id.clone());
        self.record_nav(&id);
        self.expanded_project = Some(project_group_key(&self.convs[0].working_dir));
        self.settings_open = false;
        self.more_menu_open = false;
        if !self.demo {
            tools::clear_todos(&id);
        }
        self.refresh_git_branch();
        self.refresh_active_branch_info();
        self.wb_on_conversation_change();
        self.notice = Some("已新建对话".into());
    }

    /// 演示模式：只做本地回显（不调用模型、不写库）。
    /// 选择图片后加入待发送列表（读取字节并生成缩略图预览）。
    pub fn attach_image(&mut self, path: &str) {
        let p = std::path::Path::new(path);
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image")
            .to_string();
        let Some(mime) = crate::images::mime_from_path(path) else {
            self.notice = Some(format!(
                "不支持的图片类型：{name}（仅支持 PNG / JPEG / WebP / GIF / BMP）"
            ));
            return;
        };
        let bytes = match std::fs::read(p) {
            Ok(b) => b,
            Err(e) => {
                self.notice = Some(format!("读取图片失败：{e}"));
                return;
            }
        };
        self.attach_image_bytes(name, mime, bytes);
    }

    /// 校验并把图片字节加入待发送列表（文件选择与剪贴板粘帖共用；上限 4 张 / MAX_IMAGE_BYTES）。
    pub fn attach_image_bytes(&mut self, name: String, mime: &str, bytes: Vec<u8>) {
        self.sync_pending_images_with_draft();
        if bytes.len() > crate::images::MAX_IMAGE_BYTES {
            self.notice = Some(format!(
                "图片过大：{name}（上限 {} MB）",
                crate::images::MAX_IMAGE_BYTES / 1_048_576
            ));
            return;
        }
        if self.pending_images.len() >= 4 {
            self.notice = Some("单条消息最多附带 4 张图片。".into());
            return;
        }
        let preview = crate::images::pending_preview(&bytes);
        if preview.is_none() {
            self.notice = Some(format!("无法解码图片：{name}"));
            return;
        }
        self.notice = None;
        let mut pill_id = format!("img:{name}");
        if self.pending_images.iter().any(|p| p.pill_id == pill_id) {
            let mut k = 2usize;
            while self
                .pending_images
                .iter()
                .any(|p| p.pill_id == format!("img:{name}#{k}"))
            {
                k += 1;
            }
            pill_id = format!("img:{name}#{k}");
        }
        let num = self.pending_images.len() + 1;
        let label = format!("#{num} {name}");
        self.pending_images.push(PendingImage {
            pill_id: pill_id.clone(),
            name,
            mime: mime.to_string(),
            data: bytes,
            preview,
        });
        // 在光标处插入原子行内图片胶囊（支持缩略图、光标整体跳过、退格整块删除、点击预览）。
        self.draft.insert_pill(pill_id, &label);
        self.draft.insert(" ");
    }

    /// 剪贴板粘帖的图片（PNG 字节，Ctrl+V）：加入待发送列表，命名对齐 Electron
    /// （Clipboard_1.png、Clipboard_2.png …，跳过已占用的编号）。
    pub fn attach_pasted_image(&mut self, png: Vec<u8>) {
        self.sync_pending_images_with_draft();
        if self.pending_images.len() >= 4 {
            self.notice = Some("单条消息最多附带 4 张图片。".into());
            return;
        }
        let mut n = 1usize;
        loop {
            let name = format!("Clipboard_{n}.png");
            if !self.pending_images.iter().any(|p| p.name == name) {
                self.attach_image_bytes(name, "image/png", png);
                return;
            }
            n += 1;
        }
    }

    /// 移除待发送图片（下标），并同步删除草稿中对应的行内胶囊。
    pub fn remove_pending_image(&mut self, idx: usize) {
        if idx < self.pending_images.len() {
            let removed = self.pending_images.remove(idx);
            self.remove_pill_from_draft(&removed.pill_id);
        }
    }

    /// 按胶囊 id 移除待发送图片（用于右键点击行内胶囊直接移除）。
    pub fn remove_pending_image_by_pill_id(&mut self, pill_id: &str) {
        if let Some(idx) = self.pending_images.iter().position(|p| p.pill_id == pill_id) {
            self.remove_pending_image(idx);
        }
    }

    /// 点击待发送图片胶囊（或缩略图）打开整屏大图预览。
    pub fn preview_pending_image(&mut self, idx: usize) {
        if let Some(img) = self.pending_images.get(idx).cloned() {
            let data_url = crate::images::data_url(&img.mime, &img.data);
            let block = serde_json::json!({
                "type": "image",
                "mimeType": img.mime,
                "dataUrl": data_url
            });
            self.open_image_preview(block, img.name, "待发送图片（右键胶囊或点 × 可移除）");
        }
    }

    /// 按胶囊 id 预览待发送图片（左键点击输入框内行内胶囊触发）。
    pub fn preview_pending_image_by_pill_id(&mut self, pill_id: &str) {
        if let Some(idx) = self.pending_images.iter().position(|p| p.pill_id == pill_id) {
            self.preview_pending_image(idx);
        }
    }

    /// 同步清理用户在输入框中用退格/剪切手动删掉的行内图片胶囊对应的附件。
    pub fn sync_pending_images_with_draft(&mut self) {
        if self.pending_images.is_empty() {
            return;
        }
        let alive: std::collections::HashSet<String> = self
            .draft
            .pills()
            .map(|(_, id)| id.to_string())
            .collect();
        self.pending_images.retain(|p| alive.contains(&p.pill_id));
    }

    fn remove_pill_from_draft(&mut self, pill_id: &str) {
        let range = self
            .draft
            .pills()
            .find(|(_, id)| *id == pill_id)
            .map(|(r, _)| r);
        if let Some(r) = range {
            let mut end = r.end;
            if self.draft.text.as_bytes().get(end) == Some(&b' ') {
                end += 1;
            }
            self.draft.set_selection(r.start, end);
            self.draft.insert("");
        }
    }
}
