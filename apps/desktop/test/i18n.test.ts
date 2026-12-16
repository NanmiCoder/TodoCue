import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { phrases, strings, templates, translate, type TemplateKey, type TextKey } from "../src/i18n.js";
import { estimateLabel, priorityLabel } from "../src/metadata.js";
import { testResultLabel } from "../src/notification.js";

// The copy each key produced when it was moved out of the components, word for word. A change here
// is a change to what people read: make it on purpose, in both columns.

const text: [TextKey, string, string][] = [
  ["today", "今天", "Today"],
  ["upcoming", "即将到来", "Upcoming"],
  ["all", "全部", "All"],
  ["next", "下一步", "Next up"],
  ["remaining", "剩余", "remaining"],
  ["completed", "已完成", "Completed"],
  ["add", "准备做什么？", "What’s next?"],
  ["details", "添加详情", "Add details"],
  ["save", "保存", "Save"],
  ["cancel", "返回", "Back"],
  ["settings", "设置", "Settings"],
  ["offline", "后台服务未连接，当前内容保留", "Runtime offline. Your last board is kept."],
  ["empty", "今天的安排，都在这里。", "A little cue. A clearer day."],
  ["noTasks", "暂无任务", "No tasks here"],
  ["overdue", "逾期", "Overdue"],
  ["must", "今天截止", "Due today"],
  ["scheduled", "已安排", "Scheduled"],
  ["title", "标题", "Title"],
  ["notes", "备注", "Notes"],
  ["project", "项目", "Project"],
  ["reminder", "提醒时间", "Reminder"],
  ["plan", "计划日期", "Planned date"],
  ["complete", "完成", "Complete"],
  ["snooze", "10 分钟后", "In 10 minutes"],
  ["pause", "今天暂停", "Pause today"],
  ["reload", "重新载入最新任务", "Reload latest task"],
  ["conflict", "任务已在别处修改。你的输入已保留。", "Task changed elsewhere. Your draft is kept."],
  ["language", "语言", "Language"],
  ["notch", "刘海入口", "Notch entry"],
  ["quiet", "全屏时保持安静", "Keep quiet in fullscreen"],
  ["width", "面板宽度", "Panel width"],
  ["notify", "测试系统通知", "Test notification"],
  ["notifySettings", "打开通知设置", "Open notification settings"],
  ["showPanel", "打开任务面板", "Open task panel"],
  ["hide", "收起", "Collapse"],
  ["ungrouped", "未分组", "No project"],
  ["addReminder", "新建周期提醒", "New periodic reminder"],
  ["minute", "分钟", "minutes"],
  ["newTask", "新建任务", "New task"],
  ["edit", "编辑任务", "Edit task"],
  ["plannedTimeReached", "已到计划时间", "Planned time reached"],
  ["unscheduled", "未安排", "Unscheduled"],
  ["quickAddToday", "快速添加到今天", "Quick add to today"],
  ["viewAll", "查看全部", "View all"],
  ["undo", "撤销", "Undo"],
  ["dismiss", "关闭提示", "Dismiss"],
  ["taskDeleted", "这个任务已被删除", "That task was deleted"],
  ["panelSnoozed", "将在 10 分钟后提醒", "Reminding you in 10 minutes"],
  ["orderRestored", "已恢复自动排序", "Order updated"],
  ["saved", "已保存", "Saved"],
  ["repeatingCreated", "已创建重复任务", "Repeating task created"],
  ["addATask", "新增待办", "Add a task"],
  ["quickPlaceholderWindows", "添加待办，如「明天 9 点开会」", "Add a task, try “Call at 3pm”"],
  ["quickPlaceholderToday", "添加到今天，回车创建", "Add to today, Enter to create"],
  ["quickAdd", "快速添加待办", "Quick add"],
  ["resizeWidth", "面板宽度", "Resize panel width"],
  ["resizeHeight", "面板高度", "Resize panel height"],
  ["pastDeadlineTitle", "计划晚于截止时间", "Plan is past the deadline"],
  ["keepDeadline", "保留截止日期并改期", "Reschedule and keep deadline"],
  ["cancelAction", "取消", "Cancel"],
  ["openCalendar", "打开日历", "Open calendar"],
  ["pinPanel", "固定面板", "Pin panel"],
  ["unpinPanelWindows", "取消固定，切换应用时自动收起", "Unpin to hide when switching apps"],
  ["pinPanelWindows", "固定面板，切换应用时保持显示", "Pin to keep the panel visible when switching apps"],
  ["unpinPanel", "取消固定（允许 Esc 收起）", "Unpin (allow Esc to hide)"],
  ["pinPanelHint", "固定面板，防止 Esc 误收起", "Pin the panel so Esc doesn’t hide it"],
  ["moreActions", "更多操作", "More actions"],
  ["hidePanelWindows", "收起到系统托盘 · 提醒继续运行", "Hide to the system tray · Reminders stay on"],
  ["hidePanelHint", "收起面板，任务与提醒继续运行", "Hide the panel; tasks and reminders keep running"],
  ["taskViews", "任务视图切换", "Task views"],
  ["captionUpcoming", "件即将到来", "upcoming"],
  ["captionTodos", "件待办", "to-dos"],
  ["byProject", "按项目整理", "Organized by project"],
  ["byPlanDate", "按计划日期排列", "Ordered by planned date"],
  ["preferences", "偏好设置", "Preferences"],
  ["calendar", "日历", "Calendar"],
  ["periodicReminders", "周期提醒", "Periodic reminders"],
  ["editPeriodic", "编辑周期提醒", "Edit periodic reminder"],
  ["rememberOne", "记下一件事", "A little thing to remember"],
  ["periodicRemindersMenu", "周期提醒…", "Periodic reminders…"],
  ["refresh", "刷新", "Refresh"],
  ["exportJson", "导出 JSON", "Export JSON"],
  ["quitApp", "退出 TodoCue", "Quit TodoCue"],
  ["loading", "加载中…", "Loading…"],
  ["savingMove", "正在保存移动…", "Saving the move…"],
  ["searchTasks", "搜索任务", "Search tasks"],
  ["searchPlaceholder", "搜索任务、项目或备注", "Search tasks, projects or notes"],
  ["clearSearch", "清除搜索", "Clear search"],
  ["searchHint", "清除搜索后可拖动调整顺序", "Clear the search to reorder by dragging"],
  ["connectFirst", "连接后，任务会显示在这里", "Tasks show up here once connected"],
  ["manualOrder", "手动排序 · 恢复自动排序", "Manual order · restore automatic"],
  ["completedToday", "今天已完成", "Completed today"],
  ["remindersCenter", "提醒中心", "Reminders"],
  ["notchSnoozed", "将在 10 分钟后提醒", "Reminder set for 10 minutes from now"],
  ["rescheduledTomorrow", "已改期到明天", "Rescheduled to tomorrow"],
  ["bandOffline", "TodoCue 离线，打开快览", "TodoCue is offline. Open quick look."],
  ["openQuickLook", "打开今天的快览", "Open today's quick look"],
  ["notchToday", "今天", "Today"],
  ["allClear", "已清空", "All clear"],
  ["nothingPlanned", "暂无待办", "Nothing planned"],
  ["unpinQuickLook", "取消固定快览", "Unpin quick look"],
  ["pinQuickLook", "固定快览", "Pin quick look"],
  ["reconnect", "重连", "Reconnect"],
  ["waitingForYou", "待你回应", "Waiting for you"],
  ["remindInTen", "10 分钟后提醒", "Remind in 10 minutes"],
  ["tomorrow", "明天", "Tomorrow"],
  ["moveToTomorrow", "改期到明天", "Move to tomorrow"],
  ["allClearToday", "今天已清空", "All clear today"],
  ["nothingPlannedToday", "今天还没有安排", "Nothing planned today"],
  ["notchEmptyHint", "在下方记一件事，回车就加到今天。", "Add a task below, then press Enter."],
  ["focusQuickAdd", "输入任务", "Focus quick add"],
  ["notchQuickPlaceholder", "添加到今天，回车创建", "Add to today, Enter to create"],
  ["saving", "正在保存", "Saving"],
  ["createTask", "创建任务", "Create task"],
  ["foldTitle", "先收起，提醒仍留在刘海上", "Fold away; reminders stay on the notch"],
  ["foldLabel", "收起提醒，稍后可从快览查看", "Fold reminders away. Review them in quick look."],
  ["cueKicker", "轻轻 Cue 你一下", "A little cue for you"],
  ["cueLate", "· 刚才错过了", "· A little late"],
  ["completeReminder", "完成提醒任务", "Complete reminder"],
  ["doneThisTime", "完成本次", "Done this time"],
  ["done", "完成啦", "Done"],
  ["snoozeCue", "Cue 提醒延后 10 分钟", "Snooze Cue for 10 minutes"],
  ["scheduleNone", "不设置", "None"],
  ["scheduleDate", "全天", "Date"],
  ["scheduleDateTime", "具体时间", "Date and time"],
  ["previewAttachment", "预览附件", "Preview attachment"],
  ["removeAttachment", "移除附件", "Remove attachment"],
  ["remove", "移除", "Remove"],
  ["priorityLow", "低优先级", "Low priority"],
  ["priorityMedium", "重要", "Important"],
  ["priorityHigh", "紧急", "Urgent"],
  ["notificationSettingsOpened", "已打开系统通知设置", "Opened the system notification settings"],
  ["originalTaskSaved", "原任务已保存，请在任务列表中检查。", "The original task was saved. Check it on your board."],
  ["sendFailed", "发送失败", "Could not send"],
  ["windowsNotificationSubmitted", "已提交给 Windows。若未弹出，请查看通知中心，并检查 TodoCue 的通知横幅和勿扰设置。", "Submitted to Windows. If no banner appears, check Notification Center, TodoCue’s banners and Do not disturb."],
  ["allDay", "全天", "All day"],
  ["pageUnavailable", "暂时无法打开此页。请返回重试，或重新启动 TodoCue。", "Unable to open this page. Go back and try again or restart TodoCue."],
  ["listLayout", "清单", "List"],
  ["timelineLayout", "时间轴", "Timeline"],
  ["todayLayoutLabel", "今天的显示方式", "Show today as"],
  ["triagePromptBody", "花半分钟，逐个决定放到哪天。", "Decide each one in a few seconds."],
  ["triageSortOut", "逐个处理", "Sort out"],
  ["triageAllToday", "全部放到今天", "All to today"],
  ["triageNotNow", "今天不再提示", "Not now"],
  ["overdueCleanup", "逐个清理", "Clear one by one"],
  ["triageMorningTitle", "前几天没做完的", "Left from earlier days"],
  ["triageOverdueTitle", "清理逾期", "Clear overdue"],
  ["triageAllMoved", "都放到今天了", "Moved everything to today"],
  ["movedToTrash", "已移入回收站", "Moved to the Trash"],
  ["keyboardShortcuts", "键盘快捷键", "Keyboard shortcuts"],
  ["textSize", "文字大小", "Text size"],
  ["textSizeStandard", "标准", "Standard"],
  ["textSizeLarger", "较大", "Larger"],
  ["textSizeLargest", "最大", "Largest"],
  ["readAs", "识别结果", "Read as"],
  ["chipsHint", "回车直接添加", "↵ adds it"],
  ["chipRemove", "去掉这部分", "Take these words out"],
];

const phrased: [TemplateKey, unknown[], string, string][] = [
  ["completedTask", ["Plan"], "已完成「Plan」", "Completed “Plan”"],
  ["deletedTask", ["Plan"], "已删除「Plan」", "Deleted “Plan”"],
  ["addedTask", ["Plan"], "已添加「Plan」", "Added “Plan”"],
  ["movedTo", ["2026-01-02"], "已改期到 2026-01-02", "Moved to 2026-01-02"],
  ["exportedTo", ["todocue.json"], "已导出到 todocue.json", "Exported to todocue.json"],
  ["quickAddTo", ["Fri"], "添加到 Fri…", "Add to Fri…"],
  ["pastDeadlineBody", ["Plan","Fri"], "将「Plan」改期到 Fri，会晚于原截止时间。截止日期和提醒时间将保持原值。", "Moving “Plan” to Fri lands after its deadline. The deadline and reminder keep their values."],
  ["restoreOrderIn", ["Work"], "Work恢复自动排序", "Restore automatic order in Work"],
  ["toggleCompletedToday", [true], "收起今天已完成", "Collapse completed today"],
  ["cueReminder", ["Plan"], "TodoCue 提醒：Plan", "TodoCue reminder: Plan"],
  ["bandWaiting", [2,5], "2 项提醒等你处理，今天剩余 5 项，悬停或点击展开", "2 reminders waiting, 5 left today. Hover or click to open."],
  ["bandRemaining", [5], "今天剩余 5 项，打开快览", "5 left today. Open quick look."],
  ["leftCount", [4], "还剩 4 件", "4 left"],
  ["moreTasks", [3], "还有 3 项未显示", "3 more not shown"],
  ["stackWaiting", [2], "2 件在等你", "2 waiting for you"],
  ["deferredNew", [1], "+1 条新提醒", "+1 new"],
  ["moreRemindersLabel", [3], "还有 3 件提醒，在快览里查看", "3 more reminders, see them in the quick look"],
  ["moreRemindersText", [3], "还有 3 件 · 在快览里查看", "3 more · see in quick look"],
  ["unansweredRepeats", [4], "已累计 4 次未完成", "4 unanswered"],
  ["openCue", ["Plan"], "打开提醒任务 Plan", "Open Plan"],
  ["estimateMinutes", [45], "45 分钟", "45 min"],
  ["estimateHours", [2,30], "2 小时 30 分", "2h 30m"],
  ["systemNotificationSubmitted", ["osascript"], "已提交给系统（osascript），没看到的话请检查专注模式和通知样式", "Handed to the system (osascript). If you don't see it, check Focus mode and the notification style."],
  ["plannedFor", ["21:00"], "已安排到 21:00", "Planned for 21:00"],
  ["sortedTasks", [3], "已处理 3 项", "Sorted 3 tasks"],
  ["leftFromEarlier", [5], "前几天还有 5 件没做完", "5 left from earlier days"],
  ["dontRead", ["9:00"], "不要识别「9:00」", "Don't read “9:00”"],
  ["estimateSet", [45], "预计 45 分钟", "Estimate: 45 min"],
];

const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;

describe("the copy table", () => {
  it("keeps every string word for word", () => {
    expect(Object.keys(strings).sort()).toEqual(text.map(([key]) => key).sort());
    for (const [key, zh, en] of text) {
      expect(translate("zh-CN")(key), key).toBe(zh);
      expect(translate("en")(key), key).toBe(en);
    }
  });

  it("keeps every template word for word", () => {
    expect(Object.keys(templates).sort()).toEqual(phrased.map(([key]) => key).sort());
    for (const [key, args, zh, en] of phrased) {
      const render = (language: string) => (phrases(language)[key] as (...input: unknown[]) => string)(...args);
      expect(render("zh-CN"), key).toBe(zh);
      expect(render("en"), key).toBe(en);
    }
  });

  it("has a Chinese and an English side for every key", () => {
    for (const [key, zh, en] of text) {
      expect(zh.trim(), key).not.toBe("");
      expect(cjk.test(zh), `${key} (zh)`).toBe(true);
      expect(cjk.test(en), `${key} (en)`).toBe(false);
    }
    for (const [key, , zh, en] of phrased) {
      expect(cjk.test(zh), `${key} (zh)`).toBe(true);
      expect(cjk.test(en), `${key} (en)`).toBe(false);
    }
  });

  it("reads Chinese for anything that is not English", () => {
    for (const language of ["zh-CN", "zh", "", "fr"]) {
      expect(translate(language)("today")).toBe("今天");
      expect(phrases(language).leftCount(2)).toBe("还剩 2 件");
    }
    expect(phrases("en").estimateHours(1, 0)).toBe("1h");
    expect(phrases("zh-CN").estimateHours(1, 0)).toBe("1 小时");
    expect(phrases("en").toggleCompletedToday(false)).toBe("Expand completed today");
    expect(phrases("zh-CN").toggleCompletedToday(false)).toBe("展开今天已完成");
  });

  it("is what the migrated helpers still return", () => {
    expect(estimateLabel(45, "en")).toBe("45 min");
    expect(estimateLabel(150, "zh-CN")).toBe("2 小时 30 分");
    expect(priorityLabel("high", "en")).toBe("Urgent");
    expect(priorityLabel("low", "zh-CN")).toBe("低优先级");
    expect(priorityLabel("none", "en")).toBeUndefined();
    expect(testResultLabel({ ok: false }, "en")).toBe("Could not send");
    expect(testResultLabel({ ok: true, channel: "osascript" }, "zh-CN", "macos"))
      .toBe("已提交给系统（osascript），没看到的话请检查专注模式和通知样式");
    expect(testResultLabel({ ok: true, channel: null }, "en", "macos"))
      .toBe("Handed to the system (?). If you don't see it, check Focus mode and the notification style.");
  });
});

describe("panel and notch sources", () => {
  // Their copy lives in i18n.ts; they hold no inline zh/en pair and no Chinese literal of their own.
  const dir = new URL("../src/", import.meta.url);
  const files = readdirSync(dir).filter((name) => /^(Panel|Notch)[A-Z]?\w*\.tsx?$/.test(name) && name !== "NotchPreferences.tsx");

  it("are found", () => {
    expect(files).toContain("Panel.tsx");
    expect(files).toContain("Notch.tsx");
  });

  it.each(files)("%s has no inline translation", (name) => {
    const source = readFileSync(new URL(name, dir), "utf8");
    expect(source).not.toMatch(/language === "en"/);
    expect(source).not.toMatch(cjk);
  });
});
