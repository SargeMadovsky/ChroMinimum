//! Browser feature policy. Component registration is also removed in CEF 160.
use cef::{CefString, CommandLine, ImplCommandLine};

// Origin trials can check base::FeatureList independently of Blink runtime flags.
const WEB_AI: &[&str] = &[
    "AIDecisionModelAPI",
    "AIDecisionModelAPIForWorkers",
    "AIEmbeddingsAPI",
    "AIEmbeddingsAPIForWorkers",
    "AIPromptAPI",
    "AIPromptAPIForWorkers",
    "AIPromptAPIMultimodalInput",
    "AIPromptAPIParams",
    "AIPromptAPIToolUse",
    "AIProofreadingAPI",
    "AIRewriterAPI",
    "AIRewriterAPIForWorkers",
    "AISummarizationAPI",
    "AISummarizationAPIForWorkers",
    "AIWriterAPI",
    "AIWriterAPIForWorkers",
    "TranslationAPI",
    "TranslationAPIForWorkers",
    "LanguageDetectionAPI",
    "LanguageDetectionAPIForWorkers",
];

const BROWSER: &[&str] = &[
    // Keep the existing restrictions on crowdsourcing and lock sampling.
    // RecordLockAcquisitionTime can recurse into the allocator on CEF 154.
    "AutofillServerCommunication",
    "RecordLockAcquisitionTime",
    // CM has its own search provider. Chromium must not warm Google's TLS
    // connection at start. Leave ordinary site requests and DNS intact.
    "PreconnectToSearch",
    // Disable voluntary diagnostics. Keep certificate and component updates,
    // including authenticated network time.
    "MetricsReporting",
    // The local filter handles navigation. Disable the real-time lookup paths
    // even during profile initialization, before protection_privacy::install.
    "SafeBrowsingHashPrefixRealTimeLookups",
    "HashPrefixRealTimeLookupsOhttpKeyServiceForEsb",
    // Chromium 160 DownloadTargetDeterminer::ShouldSuppressDangerousFileWarning
    // must remain false when Google lookups are off. Keep local file warnings
    // and avoid automatic reactivation of the cloud service.
    "SafeBrowsingNoProtectionSuppressWarnings",
    "SafeBrowsingNoProtectionTemporary",
    // Chromium 160 probes adapters on the GPU main thread two minutes after
    // startup. Skip only the metrics probe, keeping WebGPU and chrome://gpu.
    #[cfg(target_os = "windows")]
    "CollectWebGPUSupportMetrics",
    // CEF 160 needs the local UKM service at startup. Keep it allocated.
    // The browser metrics consent gate in 0034 denies upload consent.
    "DwaFeature",
    "PrivateMetricsFeature",
    "EnableStructuredMetrics",
    "ChromeStructuredMetrics",
    "IncidentReportingEnableUpload",
    "OptimizationHintsFetchingSRP",
    "OptimizationGuideProactivePersonalizedHintsFetching",
    "OptimizationGuideHintsBatchUpdateForActiveTabsAndTopHosts",
    // Gemini, the AI search provider and its component extensions.
    "StarterPackExpansion",
    "ContextualTasksContext",
    "ContextualTasksContextLibrary",
    "LiveCaptionSpeechRecognitionSmallExpertModel",
    "PassageEmbedder",
    "MlUrlScoring",
    "UrlScoringModel",
    "AimEnabled",
    "Aim3pEntrypoint",
    "AimEligibilityComponentExtension",
    "AiModeStartPack",
    "ApiGlicPrivate",
    "ApiContextualTasksPrivate",
    "ApiContextualTasksPrivateAba",
    "Glic",
    "GlicActor",
    "ComposeEligible",
    "CustomizeChromeWallpaperSearch",
    "OnDeviceAiDefaultEnabled",
    "ModelQualityLogging",
    "AutofillModelPredictions",
    "AutofillAiUsePrivateAi",
    // No suggestion index for our custom address field. Disable the individual
    // permission predictors, keeping the shared security component updater.
    "OmniboxOnDeviceHeadProviderIncognito",
    "OmniboxOnDeviceHeadProviderNonIncognito",
    "PermissionOnDeviceNotificationPredictions",
    "PermissionOnDeviceGeolocationPredictions",
    "PermissionPredictionsV2",
    "PermissionsAIv4",
    // Keep normal debugging and inspection.
    "DevToolsConsoleInsights",
    "DevToolsConsoleInsightsTeasers",
    "DevToolsFreestyler",
    "DevToolsGlobalAiButton",
    "DevToolsAiCodeCompletion",
    "DevToolsAiCodeCompletionStyles",
    "DevToolsAiCodeGeneration",
    "DevToolsAiGeneratedTimelineLabels",
    "DevToolsAiAssistanceFileAgent",
    "DevToolsAiAssistanceNetworkAgent",
    "DevToolsAiAssistancePerformanceAgent",
    "DevToolsAiAssistanceAccessibilityAgent",
    "DevToolsAiAssistanceStorageAgent",
    "DevToolsAiAssistanceContextSelectionAgent",
    "DevToolsAiNaturalLanguageInterface",
    "DevToolsAiOriginTrialsApis",
];

fn merge(list: &str, blink: bool, disable: bool) -> String {
    let browser = if blink { &[][..] } else { BROWSER };
    let mut keep: Vec<_> = list
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|item| {
            let name = item
                .trim_start_matches('*')
                .split(['<', ':'])
                .next()
                .unwrap();
            !browser.contains(&name) && !WEB_AI.contains(&name)
        })
        .collect();
    if disable {
        keep.extend_from_slice(browser);
        keep.extend_from_slice(WEB_AI);
    }
    keep.join(",")
}

// Windows CEF 160 normally hides both the active document and its compositor
// under another window. Keep painting that document, but use Aura's native
// occlusion tracker to limit its frames. Minimized windows and inactive tabs
// still follow Chromium's HIDDEN path.
#[cfg(target_os = "windows")]
fn window_occlusion(list: &str, disable: bool) -> String {
    let mut features: Vec<_> = list
        .split(',')
        .filter(|item| !item.is_empty())
        .filter(|item| {
            item.trim_start_matches('*').split(['<', ':']).next()
                != Some("ApplyNativeOcclusionToCompositor")
        })
        .collect();
    if !disable {
        features.push("ApplyNativeOcclusionToCompositor:type/throttle");
    }
    features.join(",")
}

pub fn apply(command: &CommandLine) {
    #[cfg(target_os = "windows")]
    {
        let key = CefString::from("disable-backgrounding-occluded-windows");
        if command.has_switch(Some(&key)) == 0 {
            command.append_switch(Some(&key));
        }
    }
    for name in [
        "enable-domain-reliability",
        "force-enable-metrics-reporting",
    ] {
        command.remove_switch(Some(&CefString::from(name)));
    }
    let off = CefString::from("disable-domain-reliability");
    if command.has_switch(Some(&off)) == 0 {
        command.append_switch(Some(&off));
    }
    for (name, blink, disable) in [
        ("enable-features", false, false),
        ("disable-features", false, true),
        ("enable-blink-features", true, false),
        ("disable-blink-features", true, true),
    ] {
        let key = CefString::from(name);
        let previous = CefString::from(&command.switch_value(Some(&key))).to_string();
        let current = merge(&previous, blink, disable);
        #[cfg(target_os = "windows")]
        let current = if blink {
            current
        } else {
            window_occlusion(&current, disable)
        };
        if previous == current {
            continue;
        }
        command.remove_switch(Some(&key));
        if !current.is_empty() {
            command.append_switch_with_value(Some(&key), Some(&CefString::from(current.as_str())));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remove_only_named_overrides_and_keep_security_and_codecs() {
        assert_eq!(
            merge(
                "Glic<Trial,AIPromptAPI:x/y,*ApiGlicPrivate,GlicOther,NetworkServiceSandbox,ChroMinimumPlatformAudioFirst",
                false,
                false
            ),
            "GlicOther,NetworkServiceSandbox,ChroMinimumPlatformAudioFirst"
        );
        assert_eq!(
            merge("AIWriterAPI,WebGPU,WebNN", true, false),
            "WebGPU,WebNN"
        );
    }
    #[test]
    fn keep_security_and_regular_user_navigation() {
        let disabled = merge("", false, true);
        let items: Vec<_> = disabled.split(',').collect();
        for name in [
            "PreconnectToSearch",
            "MetricsReporting",
            "ChromeStructuredMetrics",
        ] {
            assert!(items.contains(&name));
        }
        for name in [
            "Ukm",
            "NetworkTimeServiceQuerying",
            "CertVerificationNetworkTime",
            "SafeBrowsing",
            "OptimizationHints",
            "OptimizationTargetPrediction",
            "NetworkServiceSandbox",
            "DeviceBoundSessions",
        ] {
            assert!(!items.contains(&name));
            assert_eq!(merge(name, false, false), name);
        }
        assert_eq!(
            merge(
                "PreconnectToSearch:startup_delay_ms/50,MetricsReporting<Trial,Other",
                false,
                false
            ),
            "Other"
        );
    }
    #[test]
    #[cfg(target_os = "windows")]
    fn throttle_occluded_windows_without_disabling_the_tracker() {
        let flags =
            "Other<Trial,ApplyNativeOcclusionToCompositor:type/release,NetworkServiceSandbox";
        let expected =
            "Other<Trial,NetworkServiceSandbox,ApplyNativeOcclusionToCompositor:type/throttle";
        assert_eq!(window_occlusion(flags, false), expected);
        assert_eq!(window_occlusion(expected, false), expected);
        assert_eq!(
            window_occlusion(flags, true),
            "Other<Trial,NetworkServiceSandbox"
        );
    }
    #[test]
    #[cfg(target_os = "windows")]
    fn skip_only_the_background_webgpu_probe() {
        let probe = "CollectWebGPUSupportMetrics";
        assert_eq!(
            merge(
                "WebGPU,CollectWebGPUSupportMetrics<Trial,WebNN",
                false,
                false
            ),
            "WebGPU,WebNN"
        );
        let disabled = merge(probe, false, true);
        assert_eq!(disabled.split(',').filter(|&f| f == probe).count(), 1);
        assert!(!disabled.split(',').any(|f| f == "WebGPU"));
        assert!(!merge("", true, true).split(',').any(|f| f == probe));
    }
    #[test]
    fn offline_navigation_keeps_local_download_warnings() {
        let trial = "SafeBrowsingNoProtectionSuppressWarnings<Trial";
        let switch = format!("Other,{trial},SafeBrowsingNoProtectionTemporary");
        assert_eq!(merge(&switch, false, false), "Other");
        let flags = merge(&switch, false, true);
        for feature in [
            "SafeBrowsingNoProtectionSuppressWarnings",
            "SafeBrowsingNoProtectionTemporary",
            "SafeBrowsingHashPrefixRealTimeLookups",
            "HashPrefixRealTimeLookupsOhttpKeyServiceForEsb",
        ] {
            assert_eq!(flags.split(',').filter(|&name| name == feature).count(), 1);
        }
    }
    #[test]
    fn disable_once_in_the_right_feature_system() {
        for blink in [false, true] {
            let flags = merge("Other<Trial,Glic,AIPromptAPI,AIPromptAPI", blink, true);
            assert_eq!(merge(&flags, blink, true), flags);
            let items: Vec<_> = flags.split(',').collect();
            assert_eq!(items[0], "Other<Trial");
            for f in WEB_AI {
                assert_eq!(items.iter().filter(|x| *x == f).count(), 1);
            }
            assert_eq!(items.contains(&"ApiGlicPrivate"), !blink);
            for f in [
                "NetworkServiceSandbox",
                "SafeBrowsing",
                "PredictionModelComponentDelivery",
            ] {
                assert!(!items.contains(&f));
            }
        }
    }
}
