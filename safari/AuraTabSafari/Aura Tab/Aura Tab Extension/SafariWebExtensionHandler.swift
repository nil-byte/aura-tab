//
//  SafariWebExtensionHandler.swift
//  Aura Tab Extension
//
//  Created by Drift on 2026/6/4.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        context.completeRequest(returningItems: [], completionHandler: nil)
    }

}
