use windows::{
    core::Result,
    Win32::{
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
        UI::Accessibility::{
            CUIAutomation, IUIAutomation, IUIAutomationTextPattern, UIA_TextPatternId,
        },
    },
};

fn read() -> Result<String> {
    unsafe {
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
        let element = automation.GetFocusedElement()?;
        if element.CurrentIsPassword()?.as_bool() {
            return Ok(String::new());
        }
        let pattern: IUIAutomationTextPattern = element.GetCurrentPatternAs(UIA_TextPatternId)?;
        let selected = pattern.GetSelection()?.GetElement(0)?.GetText(4096)?;
        Ok(selected.to_string().trim().to_owned())
    }
}

pub fn text() -> String {
    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return String::new();
        }
        let selected = read().unwrap_or_default();
        CoUninitialize();
        selected
    }
}
