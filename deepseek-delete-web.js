// ==UserScript==
// @name         DeepSeek对话批量删除助手
// @namespace    http://tampermonkey.net/
// @version      1.3
// @description  选择并批量删除 DeepSeek 网页端对话（侧栏入口，支持拖拽连续选择）
// @author       Assistant
// @match        https://chat.deepseek.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        checkboxClass: 'ds-batch-checkbox',
        selectedClass: 'ds-conversation-selected',
        toolbarId: 'ds-batch-toolbar',
        confirmOverlayId: 'ds-delete-confirm-overlay',
        confirmDialogId: 'ds-delete-confirm-dialog',
        confirmCancelBtnId: 'ds-delete-confirm-cancel',
        confirmSubmitBtnId: 'ds-delete-confirm-submit',
        counterId: 'ds-selected-counter',
        progressOverlayId: 'ds-delete-progress-overlay',
        progressDialogId: 'ds-delete-progress-dialog',
        progressTextId: 'ds-delete-progress-text',
        progressBarId: 'ds-delete-progress-bar',
        progressMetaId: 'ds-delete-progress-meta',
        selectAllBtnId: 'ds-select-all-btn',
        deleteBtnId: 'ds-delete-btn',
        toggleBtnId: 'ds-toggle-mode-btn',
        headerMountId: 'ds-sidebar-tools',
        sidebarContainerSelector: '.b8812f16.a2f3d50e',
        newChatSelector: '._5a8ac7a.a084f19e',
        scrollAreaSelector: '._3586175.ds-scroll-area',
        selectionModeClass: 'ds-selection-mode',
        selectors: {
            sidebarRoot: [
                'nav',
                '[class*="sidebar"]',
                '[class*="history"]',
                '[class*="chat-list"]',
                '[class*="session"]'
            ],
            conversation: [
                'a[href^="/chat/"]',
                'a[href*="/chat/"]',
                '[data-testid*="conversation"]',
                '[data-testid*="chat"]',
                '[class*="conversation"][role="button"]',
                '[class*="chat-item"]',
                '[role="button"][class*="item"]'
            ]
        },
        scanDebounceMs: 250,
        perDeleteDelayMs: 250
    };

    let isSelectionMode = false;
    let isDeleteInProgress = false;
    let selectedConversationIds = new Set();
    let observedRoot = null;
    let conversationObserver = null;
    let rescanTimer = null;
    let apiHooksInstalled = false;
    let latestApiHeaders = {};
    let dragSelectionState = null;

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function normalizeText(text) {
        return (text || '').replace(/\s+/g, ' ').trim();
    }

    function normalizeSessionId(rawId) {
        if (!rawId) {
            return null;
        }
        const match = String(rawId).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        return match ? match[1] : null;
    }

    function isVisible(el) {
        if (!el || !(el instanceof HTMLElement)) {
            return false;
        }
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            rect.width > 0 &&
            rect.height > 0;
    }

    function shouldTrackApiHeaders(url) {
        return String(url || '').toLowerCase().includes('/api/');
    }

    function normalizeHeadersObject(input) {
        const normalized = {};
        if (!input) {
            return normalized;
        }
        Object.entries(input).forEach(([key, value]) => {
            normalized[String(key).toLowerCase()] = value;
        });
        return normalized;
    }

    function mergeTrackedHeaders(headers) {
        const normalized = normalizeHeadersObject(headers);
        const keep = [
            'authorization',
            'x-app-version',
            'x-client-locale',
            'x-client-platform',
            'x-client-timezone-offset',
            'x-client-version',
            'accept',
            'content-type'
        ];
        keep.forEach(name => {
            if (normalized[name]) {
                latestApiHeaders[name] = normalized[name];
            }
        });
    }

    function findTokenInStorage(storage) {
        if (!storage) {
            return null;
        }
        for (let i = 0; i < storage.length; i += 1) {
            const key = storage.key(i);
            const rawValue = storage.getItem(key);
            if (!rawValue) {
                continue;
            }
            if (/bearer\s+[a-z0-9._-]+/i.test(rawValue)) {
                const match = rawValue.match(/bearer\s+[a-z0-9._-]+/i);
                if (match) {
                    return match[0];
                }
            }
            if (/token|auth|session/i.test(String(key))) {
                try {
                    const parsed = JSON.parse(rawValue);
                    const values = typeof parsed === 'object' && parsed ? Object.values(parsed) : [];
                    for (const value of values) {
                        if (typeof value === 'string' && /^Bearer\s+/i.test(value)) {
                            return value;
                        }
                    }
                } catch {
                    if (/^[A-Za-z0-9._-]{20,}$/.test(rawValue)) {
                        return `Bearer ${rawValue}`;
                    }
                }
            }
        }
        return null;
    }

    function ensureAuthHeaders() {
        if (!latestApiHeaders.authorization) {
            const token =
                findTokenInStorage(window.localStorage) ||
                findTokenInStorage(window.sessionStorage);
            if (token) {
                latestApiHeaders.authorization = token;
            }
        }
        if (!latestApiHeaders.accept) latestApiHeaders.accept = '*/*';
        if (!latestApiHeaders['content-type']) latestApiHeaders['content-type'] = 'application/json';
        if (!latestApiHeaders['x-client-platform']) latestApiHeaders['x-client-platform'] = 'web';
        if (!latestApiHeaders['x-client-locale']) latestApiHeaders['x-client-locale'] = 'zh_CN';
        if (!latestApiHeaders['x-client-version']) latestApiHeaders['x-client-version'] = '2.0.0';
        if (!latestApiHeaders['x-app-version']) latestApiHeaders['x-app-version'] = '20241129.1';
        if (!latestApiHeaders['x-client-timezone-offset']) {
            latestApiHeaders['x-client-timezone-offset'] = String(-new Date().getTimezoneOffset() * 60);
        }
        return latestApiHeaders;
    }

    function installApiHooks() {
        if (apiHooksInstalled) {
            return;
        }
        apiHooksInstalled = true;

        const originalFetch = window.fetch;
        window.fetch = async function (...args) {
            const input = args[0];
            const init = args[1] || {};
            const request = input instanceof Request ? input : null;
            const url = request ? request.url : String(input || '');
            let requestHeaders = {};

            if (init.headers instanceof Headers) {
                requestHeaders = Object.fromEntries(init.headers.entries());
            } else if (Array.isArray(init.headers)) {
                requestHeaders = Object.fromEntries(init.headers);
            } else if (init.headers && typeof init.headers === 'object') {
                requestHeaders = init.headers;
            }

            if (normalizeHeadersObject(requestHeaders).authorization || shouldTrackApiHeaders(url)) {
                mergeTrackedHeaders(requestHeaders);
            }

            return originalFetch.apply(this, args);
        };

        const originalOpen = XMLHttpRequest.prototype.open;
        const originalSend = XMLHttpRequest.prototype.send;
        const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

        XMLHttpRequest.prototype.open = function (method, url, ...rest) {
            this.__ds_url = url;
            this.__ds_headers = {};
            return originalOpen.call(this, method, url, ...rest);
        };

        XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
            if (!this.__ds_headers) {
                this.__ds_headers = {};
            }
            this.__ds_headers[name] = value;
            if (String(name).toLowerCase() === 'authorization') {
                mergeTrackedHeaders({ [name]: value });
            }
            return originalSetRequestHeader.call(this, name, value);
        };

        XMLHttpRequest.prototype.send = function (body) {
            this.__ds_body = body;
            this.addEventListener('load', function () {
                const url = this.__ds_url || '';
                if (normalizeHeadersObject(this.__ds_headers || {}).authorization || shouldTrackApiHeaders(url)) {
                    mergeTrackedHeaders(this.__ds_headers || {});
                }
            });
            return originalSend.call(this, body);
        };
    }

    function isLikelyConversationElement(el) {
        if (!(el instanceof HTMLElement)) {
            return false;
        }
        if (!isVisible(el)) {
            return false;
        }
        if (el.closest(`#${CONFIG.toolbarId}, #${CONFIG.toggleBtnId}`)) {
            return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.height < 24 || rect.width < 80) {
            return false;
        }
        const text = normalizeText(el.textContent);
        return !!text && text.length <= 200;
    }

    function findSidebarRoot() {
        const candidates = [];

        for (const selector of CONFIG.selectors.sidebarRoot) {
            document.querySelectorAll(selector).forEach(root => {
                if (!isVisible(root)) {
                    return;
                }
                const rect = root.getBoundingClientRect();
                candidates.push({
                    element: root,
                    area: rect.width * rect.height
                });
            });
        }

        if (candidates.length) {
            candidates.sort((a, b) => b.area - a.area);
            return candidates[0].element;
        }

        const navLinks = Array.from(document.querySelectorAll('a[href*="/chat/"]')).filter(isVisible);
        if (navLinks.length) {
            const parentCounts = new Map();
            navLinks.forEach(link => {
                let current = link.parentElement;
                for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
                    parentCounts.set(current, (parentCounts.get(current) || 0) + 1);
                }
            });

            const inferredRoot = Array.from(parentCounts.entries())
                .filter(([, count]) => count >= 3)
                .sort((a, b) => b[1] - a[1])[0]?.[0];

            if (inferredRoot) {
                return inferredRoot;
            }
        }

        return document.body;
    }

    function getConversationElements() {
        const root = findSidebarRoot();
        const matched = [];

        for (const selector of CONFIG.selectors.conversation) {
            root.querySelectorAll(selector).forEach(el => {
                if (isLikelyConversationElement(el)) {
                    matched.push(el);
                }
            });
        }

        return Array.from(new Set(matched)).filter(el => {
            const href = el.getAttribute('href') || '';
            const text = normalizeText(el.textContent);
            return href.includes('/chat/') || text.length > 0;
        });
    }

    function getConversationId(element) {
        const link = element.closest('a[href*="/chat/"]') || element.querySelector('a[href*="/chat/"]');
        const href = link?.getAttribute('href') || element.getAttribute('href');
        const dataId =
            element.getAttribute('data-id') ||
            element.getAttribute('data-key') ||
            element.getAttribute('data-conversation-id') ||
            element.getAttribute('data-chat-id');
        const label = normalizeText(element.textContent).slice(0, 80);
        return href || dataId || label;
    }

    function getSelectedConversationElements() {
        return getConversationElements().filter(el => selectedConversationIds.has(getConversationId(el)));
    }

    function ensureHeaderMount() {
        let mount = document.getElementById(CONFIG.headerMountId);
        if (mount) {
            mount.className = '';
            return mount;
        }

        mount = document.createElement('div');
        mount.id = CONFIG.headerMountId;
        mount.className = '';

        const sidebarContainer = document.querySelector(CONFIG.sidebarContainerSelector);
        const newChatButton = sidebarContainer?.querySelector(CONFIG.newChatSelector);
        const scrollArea = sidebarContainer?.querySelector(CONFIG.scrollAreaSelector);

        if (sidebarContainer && newChatButton) {
            newChatButton.insertAdjacentElement('afterend', mount);
        } else if (sidebarContainer && scrollArea) {
            sidebarContainer.insertBefore(mount, scrollArea);
        } else {
            const sidebarRoot = findSidebarRoot();
            sidebarRoot.insertBefore(mount, sidebarRoot.firstChild);
        }

        return mount;
    }

    function injectStyles() {
        const style = document.createElement('style');
        style.textContent = `
            #${CONFIG.headerMountId},
            #${CONFIG.headerMountId} button,
            #${CONFIG.toolbarId},
            #${CONFIG.toolbarId} button,
            #${CONFIG.confirmDialogId},
            #${CONFIG.confirmDialogId} button,
            #${CONFIG.confirmDialogId} h3,
            #${CONFIG.confirmDialogId} p {
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif !important;
            }

            #${CONFIG.headerMountId} {
                position: relative;
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin: 8px 0 10px;
                padding: 0;
                overflow: visible;
                box-sizing: border-box;
            }

            #${CONFIG.toggleBtnId} {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
                width: 100%;
                min-height: 40px;
                padding: 0 20px;
                border: 0;
                border-radius: 999px;
                background: #43454a;
                color: rgba(255, 255, 255, 0.96);
                box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.05);
                cursor: pointer;
                font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
                white-space: nowrap;
                transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease, transform 140ms ease;
            }

            #${CONFIG.toggleBtnId}:hover {
                background: #4b4e53;
            }

            #${CONFIG.toggleBtnId}.active {
                background: rgba(207, 51, 65, 0.22);
                color: #ffb7be;
                box-shadow: inset 0 0 0 1px rgba(207, 51, 65, 0.14);
            }

            #${CONFIG.toggleBtnId} .ds-batch-toggle-icon,
            #${CONFIG.toolbarId} .ds-batch-toggle-icon {
                width: 16px;
                height: 16px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                color: currentColor;
                flex: 0 0 auto;
            }

            #${CONFIG.toggleBtnId} .ds-batch-toggle-text,
            #${CONFIG.toolbarId} .ds-batch-toggle-text {
                flex: 0 1 auto;
            }

            #${CONFIG.toggleBtnId} .ds-batch-toggle-text {
                text-align: center;
            }

            #${CONFIG.toggleBtnId}.active .ds-batch-toggle-icon,
            #${CONFIG.toggleBtnId}.active .ds-batch-toggle-text {
                color: var(--dsw-alias-function-danger-default, #cf3341);
            }

            #${CONFIG.toolbarId} {
                position: absolute;
                left: calc(100% + 14px);
                top: 0;
                z-index: 2147483646;
                display: none;
                align-items: center;
                width: max-content;
                max-width: 280px;
                gap: 10px;
                margin: 0;
                padding: 10px;
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: 16px;
                background: rgba(33, 34, 38, 0.96);
                box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
                backdrop-filter: blur(12px);
                color: #fff;
                font: 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
            }

            #${CONFIG.toolbarId}.show {
                display: flex;
            }

            #${CONFIG.toolbarId} .ds-batch-row {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: nowrap;
            }

            #${CONFIG.toolbarId} button {
                min-height: 32px;
                padding: 0 12px;
                border: 0;
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.09);
                color: rgba(255, 255, 255, 0.92);
                cursor: pointer;
                font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
            }

            #${CONFIG.toolbarId} button:hover {
                background: rgba(255, 255, 255, 0.14);
            }

            #${CONFIG.deleteBtnId} {
                background: rgba(207, 51, 65, 0.16) !important;
                color: #ffb7be !important;
            }

            #${CONFIG.counterId} {
                min-width: 58px;
                min-height: 32px;
                padding: 0 10px;
                border-radius: 999px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                background: rgba(255, 255, 255, 0.08);
                text-align: center;
                font-weight: 600;
                white-space: nowrap;
            }

            #${CONFIG.confirmOverlayId} {
                position: fixed;
                inset: 0;
                z-index: 2147483647;
                display: flex;
                align-items: center;
                justify-content: center;
                background: rgba(0, 0, 0, 0.56);
                backdrop-filter: blur(4px);
            }

            #${CONFIG.confirmDialogId} {
                width: min(420px, calc(100vw - 32px));
                padding: 28px 28px 26px;
                border-radius: 28px;
                border: 1px solid rgba(255, 255, 255, 0.08);
                background: #2f2f33;
                box-shadow: 0 20px 60px rgba(0, 0, 0, 0.32);
                color: rgba(255, 255, 255, 0.96);
                box-sizing: border-box;
            }

            #${CONFIG.confirmDialogId} h3 {
                margin: 0 0 14px;
                font: 700 16px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
                color: #fff;
            }

            #${CONFIG.confirmDialogId} p {
                margin: 0;
                color: rgba(255, 255, 255, 0.84);
                font: 500 14px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
            }

            #${CONFIG.confirmDialogId} .ds-confirm-actions {
                display: flex;
                justify-content: flex-end;
                gap: 12px;
                margin-top: 26px;
            }

            #${CONFIG.confirmDialogId} button {
                min-width: 82px;
                height: 38px;
                padding: 0 18px;
                border-radius: 999px;
                font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
                cursor: pointer;
                transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
            }

            #${CONFIG.confirmCancelBtnId} {
                border: 1px solid rgba(255, 255, 255, 0.12);
                background: rgba(255, 255, 255, 0.08);
                color: rgba(255, 255, 255, 0.94);
            }

            #${CONFIG.confirmCancelBtnId}:hover {
                background: rgba(255, 255, 255, 0.12);
            }

            #${CONFIG.confirmSubmitBtnId} {
                border: 1px solid rgba(232, 84, 84, 0.72);
                background: transparent;
                color: #ff6f6f;
            }

            #${CONFIG.confirmSubmitBtnId}:hover {
                background: rgba(232, 84, 84, 0.08);
            }

            #${CONFIG.progressOverlayId} {
                position: fixed;
                inset: 0;
                z-index: 2147483647;
                display: none;
                align-items: center;
                justify-content: center;
                background: rgba(0, 0, 0, 0.56);
                backdrop-filter: blur(4px);
            }

            #${CONFIG.progressOverlayId}.show {
                display: flex;
            }

            #${CONFIG.progressDialogId} {
                width: min(420px, calc(100vw - 32px));
                padding: 28px 28px 24px;
                border-radius: 28px;
                border: 1px solid rgba(255, 255, 255, 0.08);
                background: #2f2f33;
                box-shadow: 0 20px 60px rgba(0, 0, 0, 0.32);
                color: rgba(255, 255, 255, 0.96);
                box-sizing: border-box;
            }

            #${CONFIG.progressDialogId} h3 {
                margin: 0 0 12px;
                font: 700 16px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
                color: #fff;
            }

            #${CONFIG.progressTextId} {
                margin: 0 0 18px;
                color: rgba(255, 255, 255, 0.84);
                font: 500 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
            }

            #${CONFIG.progressBarId} {
                position: relative;
                width: 100%;
                height: 10px;
                overflow: hidden;
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.08);
            }

            #${CONFIG.progressBarId}::before {
                content: '';
                position: absolute;
                inset: 0;
                width: var(--ds-progress-width, 0%);
                border-radius: inherit;
                background: linear-gradient(90deg, #5f7cff 0%, #7e97ff 100%);
                transition: width 220ms ease;
            }

            #${CONFIG.progressMetaId} {
                margin-top: 14px;
                color: rgba(255, 255, 255, 0.68);
                font-size: 12px;
                line-height: 1.4;
                text-align: right;
            }

            @media (max-width: 900px) {
                #${CONFIG.toolbarId} {
                    left: 0;
                    top: calc(100% + 10px);
                    width: min(100%, calc(100vw - 32px));
                    max-width: min(320px, calc(100vw - 32px));
                }

                #${CONFIG.toolbarId} .ds-batch-row {
                    width: 100%;
                    justify-content: space-between;
                }

            }

            @media (max-width: 520px) {
                #${CONFIG.toolbarId} {
                    left: calc(100% + 8px);
                    right: auto;
                    top: 0;
                    width: 156px;
                    max-width: 156px;
                    gap: 6px;
                    padding: 6px;
                    border-radius: 14px;
                }

                #${CONFIG.toolbarId} .ds-batch-row {
                    width: 100%;
                    flex-direction: column;
                    align-items: stretch;
                    gap: 6px;
                }

                #${CONFIG.counterId},
                #${CONFIG.toolbarId} button {
                    width: 100%;
                    min-width: 0;
                    flex: none;
                    min-height: 28px;
                    height: 28px;
                    padding: 0 8px;
                    border-radius: 10px;
                    font-size: 11px;
                }

                #${CONFIG.counterId} {
                    justify-content: center;
                    background: rgba(255, 255, 255, 0.06);
                    font-weight: 600;
                    border-radius: 999px;
                }
            }

            .${CONFIG.checkboxClass} {
                display: none !important;
            }

            .${CONFIG.selectedClass} {
                box-shadow: inset 3px 0 0 #4257d6 !important;
                background: rgba(66, 87, 214, 0.10) !important;
            }

            body.${CONFIG.selectionModeClass} [data-ds-conv-id] {
                user-select: none;
            }
        `;
        document.head.appendChild(style);
    }

    function createToolbar() {
        const toolbar = document.createElement('div');
        toolbar.id = CONFIG.toolbarId;
        toolbar.innerHTML = `
            <div class="ds-batch-row">
                <span id="${CONFIG.counterId}">已选: 0</span>
                <button id="${CONFIG.selectAllBtnId}" type="button">全选</button>
                <button id="${CONFIG.deleteBtnId}" type="button">删除选中</button>
            </div>
        `;
        ensureHeaderMount().appendChild(toolbar);

        document.getElementById(CONFIG.selectAllBtnId).addEventListener('click', selectAllVisible);
        document.getElementById(CONFIG.deleteBtnId).addEventListener('click', deleteSelected);
    }

    function createButtons() {
        const toggleBtn = document.createElement('button');
        toggleBtn.id = CONFIG.toggleBtnId;
        toggleBtn.type = 'button';
        toggleBtn.title = 'Ctrl+D';
        toggleBtn.setAttribute('aria-label', 'Ctrl+D');
        toggleBtn.innerHTML = `
            <span class="ds-batch-toggle-icon" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M2.2 3.4C2.2 2.737 2.737 2.2 3.4 2.2H12.6C13.263 2.2 13.8 2.737 13.8 3.4V5C13.8 5.663 13.263 6.2 12.6 6.2H3.4C2.737 6.2 2.2 5.663 2.2 5V3.4Z" fill="currentColor"/>
                    <path d="M2.2 8.2C2.2 7.537 2.737 7 3.4 7H8.6C9.263 7 9.8 7.537 9.8 8.2V9.8C9.8 10.463 9.263 11 8.6 11H3.4C2.737 11 2.2 10.463 2.2 9.8V8.2Z" fill="currentColor"/>
                    <path d="M11.35 8.15C11.35 7.846 11.596 7.6 11.9 7.6H13.55C13.854 7.6 14.1 7.846 14.1 8.15V12.85C14.1 13.154 13.854 13.4 13.55 13.4H11.9C11.596 13.4 11.35 13.154 11.35 12.85V8.15Z" fill="currentColor"/>
                </svg>
            </span>
            <span class="ds-batch-toggle-text">删除对话</span>
        `;
        toggleBtn.addEventListener('click', toggleSelectionMode);
        ensureHeaderMount().appendChild(toggleBtn);
    }

    function ensureProgressOverlay() {
        let overlay = document.getElementById(CONFIG.progressOverlayId);
        if (overlay) {
            return overlay;
        }

        overlay = document.createElement('div');
        overlay.id = CONFIG.progressOverlayId;
        overlay.innerHTML = `
            <div id="${CONFIG.progressDialogId}" role="dialog" aria-modal="true" aria-labelledby="${CONFIG.progressDialogId}-title">
                <h3 id="${CONFIG.progressDialogId}-title">正在删除对话</h3>
                <p id="${CONFIG.progressTextId}">请稍候，正在处理删除请求。</p>
                <div id="${CONFIG.progressBarId}"></div>
                <div id="${CONFIG.progressMetaId}">0 / 0</div>
            </div>
        `;
        document.body.appendChild(overlay);
        return overlay;
    }

    function updateCounter() {
        const counter = document.getElementById(CONFIG.counterId);
        if (counter) {
            counter.textContent = `已选: ${selectedConversationIds.size}`;
        }
        updateSelectAllButton();
    }

    function getVisibleSelectableItems() {
        return getConversationElements().map(element => ({
            element,
            checkbox: element.querySelector(`:scope > .${CONFIG.checkboxClass}`),
            id: getConversationId(element)
        })).filter(item => item.checkbox);
    }

    function updateSelectAllButton() {
        const selectAllBtn = document.getElementById(CONFIG.selectAllBtnId);
        if (!selectAllBtn) {
            return;
        }
        const items = getVisibleSelectableItems();
        const allSelected = items.length > 0 && items.every(item => selectedConversationIds.has(item.id));
        selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
    }

    function updateDeleteProgress(current, total, failed = 0, title = '正在删除对话', description = '请稍候，正在处理删除请求。') {
        const overlay = ensureProgressOverlay();
        const dialog = overlay.querySelector(`#${CONFIG.progressDialogId}`);
        const titleEl = dialog.querySelector('h3');
        const textEl = dialog.querySelector(`#${CONFIG.progressTextId}`);
        const barEl = dialog.querySelector(`#${CONFIG.progressBarId}`);
        const metaEl = dialog.querySelector(`#${CONFIG.progressMetaId}`);

        if (!total) {
            overlay.classList.remove('show');
            barEl.style.setProperty('--ds-progress-width', '0%');
            metaEl.textContent = '0 / 0';
            return;
        }

        titleEl.textContent = title;
        textEl.textContent = description;
        metaEl.textContent = failed > 0
            ? `${current} / ${total}，失败 ${failed}`
            : `${current} / ${total}`;
        barEl.style.setProperty('--ds-progress-width', `${Math.max(6, Math.min(100, (current / total) * 100))}%`);
        overlay.classList.add('show');
    }

    function clearSelection() {
        selectedConversationIds.clear();
        document.querySelectorAll(`.${CONFIG.selectedClass}`).forEach(el => {
            el.classList.remove(CONFIG.selectedClass);
        });
        document.querySelectorAll(`.${CONFIG.checkboxClass}`).forEach(cb => {
            cb.checked = false;
        });
        updateCounter();
    }

    function setElementSelectableStyle(element) {
        const style = window.getComputedStyle(element);
        if (style.position === 'static') {
            element.style.position = 'relative';
        }
    }

    function syncCheckboxState(element, checkbox) {
        const id = getConversationId(element);
        const checked = selectedConversationIds.has(id);
        checkbox.checked = checked;
        element.classList.toggle(CONFIG.selectedClass, checked);
        element.dataset.dsConvId = id;
    }

    function handleSelectionToggle(element, checkbox, forceValue) {
        const id = getConversationId(element);
        const nextChecked = typeof forceValue === 'boolean' ? forceValue : !selectedConversationIds.has(id);

        if (nextChecked) {
            selectedConversationIds.add(id);
        } else {
            selectedConversationIds.delete(id);
        }

        checkbox.checked = nextChecked;
        element.classList.toggle(CONFIG.selectedClass, nextChecked);
        updateCounter();
    }

    function attachCheckbox(element) {
        setElementSelectableStyle(element);
        let checkbox = element.querySelector(`:scope > .${CONFIG.checkboxClass}`);
        if (!checkbox) {
            checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = CONFIG.checkboxClass;
            element.appendChild(checkbox);
        }

        if (element.dataset.dsSelectionBound !== 'true') {
            checkbox.addEventListener('click', event => {
                const currentCheckbox = element.querySelector(`:scope > .${CONFIG.checkboxClass}`);
                if (!currentCheckbox) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                handleSelectionToggle(element, currentCheckbox, !currentCheckbox.checked);
            });

            element.addEventListener('mousedown', event => {
                const currentCheckbox = element.querySelector(`:scope > .${CONFIG.checkboxClass}`);
                if (!isSelectionMode || isDeleteInProgress || event.button !== 0) {
                    return;
                }
                if (event.target === currentCheckbox) {
                    return;
                }
                dragSelectionState = {
                    checked: !selectedConversationIds.has(getConversationId(element)),
                    moved: false,
                    startedId: getConversationId(element),
                    suppressClick: false
                };
            }, true);

            element.addEventListener('mouseenter', () => {
                const currentCheckbox = element.querySelector(`:scope > .${CONFIG.checkboxClass}`);
                if (!currentCheckbox) {
                    return;
                }
                if (!isSelectionMode || isDeleteInProgress || !dragSelectionState) {
                    return;
                }
                dragSelectionState.moved = true;
                dragSelectionState.suppressClick = true;
                handleSelectionToggle(element, currentCheckbox, dragSelectionState.checked);
            });

            element.addEventListener('click', event => {
                const currentCheckbox = element.querySelector(`:scope > .${CONFIG.checkboxClass}`);
                if (!currentCheckbox) {
                    return;
                }
                if (!isSelectionMode || isDeleteInProgress) {
                    return;
                }
                if (event.target === currentCheckbox) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                if (dragSelectionState?.suppressClick) {
                    return;
                }
                if (dragSelectionState && dragSelectionState.startedId === getConversationId(element) && !dragSelectionState.moved) {
                    handleSelectionToggle(element, currentCheckbox, dragSelectionState.checked);
                    dragSelectionState.suppressClick = true;
                    return;
                }
                handleSelectionToggle(element, currentCheckbox);
            }, true);

            element.dataset.dsSelectionBound = 'true';
        }

        syncCheckboxState(element, checkbox);
    }

    function refreshConversationDecorations() {
        if (!isSelectionMode) {
            return;
        }
        const finalMount = ensureHeaderMount();
        const toggleBtn = document.getElementById(CONFIG.toggleBtnId);
        const toolbar = document.getElementById(CONFIG.toolbarId);
        if (toggleBtn && !finalMount.contains(toggleBtn)) finalMount.appendChild(toggleBtn);
        if (toolbar && !finalMount.contains(toolbar)) finalMount.appendChild(toolbar);
        getConversationElements().forEach(attachCheckbox);
        updateCounter();
    }

    function removeCheckboxes() {
        document.querySelectorAll(`.${CONFIG.checkboxClass}`).forEach(el => el.remove());
        document.querySelectorAll(`.${CONFIG.selectedClass}`).forEach(el => {
            el.classList.remove(CONFIG.selectedClass);
        });
    }

    function selectAllVisible() {
        const items = getVisibleSelectableItems();
        const allSelected = items.length > 0 && items.every(item => selectedConversationIds.has(item.id));
        items.forEach(({ element, checkbox }) => {
            handleSelectionToggle(element, checkbox, !allSelected);
        });
    }

    function toggleSelectionMode() {
        isSelectionMode = !isSelectionMode;

        const toolbar = document.getElementById(CONFIG.toolbarId);
        const toggleBtn = document.getElementById(CONFIG.toggleBtnId);

        if (isSelectionMode) {
            document.body.classList.add(CONFIG.selectionModeClass);
            toolbar.classList.add('show');
            toggleBtn.classList.add('active');
            const text = toggleBtn.querySelector('.ds-batch-toggle-text');
            if (text) text.textContent = '退出选择';
            toggleBtn.title = 'Ctrl+D';
            toggleBtn.setAttribute('aria-label', 'Ctrl+D');
            dragSelectionState = null;
            removeCheckboxes();
            clearSelection();
            refreshConversationDecorations();
            ensureObserver();
            return;
        }

        document.body.classList.remove(CONFIG.selectionModeClass);
        toolbar.classList.remove('show');
        toggleBtn.classList.remove('active');
        const text = toggleBtn.querySelector('.ds-batch-toggle-text');
        if (text) text.textContent = '删除对话';
        toggleBtn.title = 'Ctrl+D';
        toggleBtn.setAttribute('aria-label', 'Ctrl+D');
        dragSelectionState = null;
        updateDeleteProgress(0, 0);
        clearSelection();
        removeCheckboxes();
    }

    function scheduleRefresh() {
        if (!isSelectionMode) {
            return;
        }
        window.clearTimeout(rescanTimer);
        rescanTimer = window.setTimeout(refreshConversationDecorations, CONFIG.scanDebounceMs);
    }

    function ensureObserver() {
        const nextRoot = findSidebarRoot();
        if (conversationObserver && observedRoot === nextRoot) {
            return;
        }

        if (conversationObserver) {
            conversationObserver.disconnect();
        }

        observedRoot = nextRoot;
        conversationObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type === 'childList' && (mutation.addedNodes.length || mutation.removedNodes.length)) {
                    scheduleRefresh();
                    return;
                }
            }
        });

        conversationObserver.observe(observedRoot, {
            childList: true,
            subtree: true
        });
    }

    function showDeleteConfirm(total) {
        return new Promise(resolve => {
            const existing = document.getElementById(CONFIG.confirmOverlayId);
            if (existing) {
                existing.remove();
            }

            const overlay = document.createElement('div');
            overlay.id = CONFIG.confirmOverlayId;
            overlay.innerHTML = `
                <div id="${CONFIG.confirmDialogId}" role="dialog" aria-modal="true" aria-labelledby="${CONFIG.confirmDialogId}-title">
                    <h3 id="${CONFIG.confirmDialogId}-title">永久删除对话</h3>
                    <p>删除后，该对话将不可恢复，由该对话生成的分享链接也将失效。确认删除 ${total} 个对话吗？</p>
                    <div class="ds-confirm-actions">
                        <button id="${CONFIG.confirmCancelBtnId}" type="button">取消</button>
                        <button id="${CONFIG.confirmSubmitBtnId}" type="button">删除</button>
                    </div>
                </div>
            `;

            const cleanup = result => {
                document.removeEventListener('keydown', handleKeydown, true);
                overlay.remove();
                resolve(result);
            };

            const handleKeydown = event => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    cleanup(false);
                }
            };

            overlay.addEventListener('click', event => {
                if (event.target === overlay) {
                    cleanup(false);
                }
            });

            overlay.querySelector(`#${CONFIG.confirmCancelBtnId}`).addEventListener('click', () => cleanup(false));
            overlay.querySelector(`#${CONFIG.confirmSubmitBtnId}`).addEventListener('click', () => cleanup(true));
            document.addEventListener('keydown', handleKeydown, true);
            document.body.appendChild(overlay);
            overlay.querySelector(`#${CONFIG.confirmSubmitBtnId}`).focus();
        });
    }

    function extractChatSessionId(conversationId) {
        const match = String(conversationId || '').match(/\/a\/chat\/s\/([0-9a-f-]+)/i);
        return match ? match[1] : null;
    }

    function getCurrentConversationId() {
        const match = window.location.pathname.match(/\/a\/chat\/s\/([0-9a-f-]+)/i);
        return match ? `/a/chat/s/${match[1]}` : null;
    }

    async function deleteConversationByApi(chatSessionId) {
        const headers = ensureAuthHeaders();
        if (!headers.authorization) {
            throw new Error('缺少 authorization，请刷新页面后重试');
        }

        const response = await fetch('/api/v0/chat_session/delete', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({
                chat_session_id: chatSessionId
            })
        });

        let payload = null;
        try {
            payload = await response.json();
        } catch {
            payload = null;
        }

        if (!response.ok) {
            throw new Error(`删除接口失败: HTTP ${response.status}`);
        }

        if (!payload || payload.code !== 0 || payload.data?.biz_code !== 0) {
            throw new Error(`删除接口返回异常: ${JSON.stringify(payload)}`);
        }
    }

    async function deleteConversationElement(element) {
        const conversationId = getConversationId(element);
        const chatSessionId = extractChatSessionId(conversationId);
        if (!chatSessionId) {
            throw new Error('无法解析 chat_session_id');
        }

        await deleteConversationByApi(chatSessionId);
        await sleep(CONFIG.perDeleteDelayMs);
        return conversationId;
    }

    async function deleteSelected() {
        if (selectedConversationIds.size === 0) {
            alert('请先选择要删除的对话');
            return;
        }

        const total = selectedConversationIds.size;
        if (!(await showDeleteConfirm(total))) {
            return;
        }

        const targets = getSelectedConversationElements();
        if (!targets.length) {
            alert('没有找到对应的对话节点，请刷新页面后重试。');
            return;
        }

        let success = 0;
        let failed = 0;
        let deletedCurrentConversation = false;
        const currentConversationId = getCurrentConversationId();
        isDeleteInProgress = true;
        updateDeleteProgress(0, total, 0);

        try {
            for (const element of targets) {
                try {
                    const deletedConversationId = await deleteConversationElement(element);
                    if (deletedConversationId === currentConversationId) {
                        deletedCurrentConversation = true;
                    }
                    success += 1;
                } catch (error) {
                    failed += 1;
                    console.error('[DeepSeek批量删除] 删除失败', {
                        conversationId: getConversationId(element),
                        message: error?.message || String(error)
                    });
                }
                updateDeleteProgress(success + failed, total, failed);
            }
        } finally {
            isDeleteInProgress = false;
        }

        clearSelection();
        updateDeleteProgress(0, 0);

        if (success > 0) {
            if (deletedCurrentConversation) {
                window.location.href = 'https://chat.deepseek.com/';
                return;
            }
            window.location.reload();
            return;
        }

        if (failed > 0) {
            alert('删除失败，请刷新页面后重试。');
        }

        await sleep(300);
        refreshConversationDecorations();
    }

    function setupKeyboardShortcuts() {
        document.addEventListener('keydown', event => {
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'd') {
                event.preventDefault();
                toggleSelectionMode();
                return;
            }

            if (event.key === 'Escape' && isSelectionMode) {
                event.preventDefault();
                toggleSelectionMode();
                return;
            }

            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && isSelectionMode) {
                event.preventDefault();
                selectAllVisible();
                return;
            }

            if (event.key === 'Delete' && isSelectionMode && selectedConversationIds.size > 0) {
                event.preventDefault();
                deleteSelected();
            }
        });
    }

    function init() {
        injectStyles();
        createButtons();
        createToolbar();
        setupKeyboardShortcuts();
    }

    document.addEventListener('mouseup', () => {
        dragSelectionState = null;
    });

    window.addEventListener('blur', () => {
        dragSelectionState = null;
    });

    installApiHooks();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        window.setTimeout(init, 1200);
    }
})();
