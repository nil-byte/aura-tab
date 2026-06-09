//
//  ViewController.swift
//  Aura Tab
//
//  Created by Drift on 2026/6/4.
//

import Cocoa
import SafariServices
import WebKit

let extensionBundleIdentifier = "\(Bundle.main.bundleIdentifier ?? "com.nilbyte.auratab.safari").Extension"

class ViewController: NSViewController, WKNavigationDelegate, WKScriptMessageHandler {

    @IBOutlet var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()

        self.webView.navigationDelegate = self
        if #available(macOS 15.0, *) {
            self.webView.configuration.writingToolsBehavior = .none
        }

        self.webView.configuration.userContentController.add(self, name: "controller")

        guard let mainUrl = Bundle.main.url(forResource: "Main", withExtension: "html"),
              let resourceUrl = Bundle.main.resourceURL else {
            return
        }

        self.webView.loadFileURL(mainUrl, allowingReadAccessTo: resourceUrl)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { (state, error) in
            guard let state = state, error == nil else {
                return
            }

            DispatchQueue.main.async {
                if #available(macOS 13, *) {
                    webView.evaluateJavaScript("show(\(state.isEnabled), true)")
                } else {
                    webView.evaluateJavaScript("show(\(state.isEnabled), false)")
                }
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? String, body == "open-preferences" else {
            return
        }

        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in
            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }

}
