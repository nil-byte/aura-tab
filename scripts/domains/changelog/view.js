import { t, initHtmlI18n } from '../../platform/i18n.js';

const cls = {
    root: 'changelog-popover',
    header: 'changelog-header',
    title: 'changelog-title',
    version: 'changelog-version',
    list: 'changelog-list',
    actions: 'changelog-actions',
    btnClose: 'changelog-btn-close',
    btnMore: 'changelog-btn-more',
    hidden: 'changelog-hidden',
    open: 'changelog-open'
};

function createRoot() {
    let root = document.querySelector(`.${cls.root}`);
    if (!root) {
        root = document.createElement('div');
        root.className = `${cls.root} ${cls.hidden}`;
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'false');
        root.tabIndex = -1;
        const header = document.createElement('div');
        header.className = cls.header;
        const title = document.createElement('div');
        title.className = cls.title;
        const ver = document.createElement('div');
        ver.className = cls.version;
        header.append(title, ver);
        const ul = document.createElement('ul');
        ul.className = cls.list;
        const actions = document.createElement('div');
        actions.className = cls.actions;
        const btnMore = document.createElement('button');
        btnMore.type = 'button';
        btnMore.className = cls.btnMore;
        btnMore.dataset.i18n = 'changelog_learn_more';
        const btnClose = document.createElement('button');
        btnClose.type = 'button';
        btnClose.className = cls.btnClose;
        btnClose.dataset.i18n = 'changelog_close';
        actions.append(btnClose, btnMore);
        root.append(header, ul, actions);
        document.body.appendChild(root);
    }
    return root;
}

function renderVersion(verEl, version) {
    const subtitle = document.createElement('span');
    subtitle.dataset.i18n = 'changelog_subtitle';
    subtitle.textContent = t('changelog_subtitle');
    verEl.replaceChildren(subtitle, document.createTextNode(` ${version || ''}`));
}

export function mount({ title, version, items, moreUrl, onClose, onMore }) {
    const root = createRoot();
    root.classList.remove(cls.open);
    const titleEl = root.querySelector(`.${cls.title}`);
    titleEl.dataset.i18n = 'changelog_title';
    titleEl.textContent = title || t('changelog_title');

    const verEl = root.querySelector(`.${cls.version}`);
    renderVersion(verEl, version);

    const listEl = root.querySelector(`.${cls.list}`);
    listEl.replaceChildren();
    (items || []).forEach((s) => {
        const li = document.createElement('li');
        li.textContent = String(s || '');
        listEl.appendChild(li);
    });

    // Initialize i18n
    initHtmlI18n(root);

    const btnMore = root.querySelector(`.${cls.btnMore}`);
    const btnClose = root.querySelector(`.${cls.btnClose}`);

    btnMore.style.display = '';
    btnMore.onclick = () => {
        if (onMore) onMore(moreUrl);
    };
    btnClose.onclick = () => {
        if (onClose) onClose();
        hide();
    };
    show(() => (btnMore.style.display !== 'none' ? btnMore.focus() : btnClose.focus()));
}

export function isVisible() {
    const root = document.querySelector(`.${cls.root}`);
    return root && root.classList.contains(cls.open);
}

export function updateContent({ items, version }) {
    const root = createRoot();
    // Update list
    const listEl = root.querySelector(`.${cls.list}`);
    listEl.replaceChildren();
    (items || []).forEach((s) => {
        const li = document.createElement('li');
        li.textContent = String(s || '');
        listEl.appendChild(li);
    });

    // Update version if needed
    if (version) {
        const verEl = root.querySelector(`.${cls.version}`);
        renderVersion(verEl, version);
    }

    // Re-run i18n
    initHtmlI18n(root);
}

export function show(focusCb) {
    const root = createRoot();
    root.classList.remove(cls.hidden);
    requestAnimationFrame(() => {
        root.classList.add(cls.open);
        if (typeof focusCb === 'function') focusCb();
    });
}

export function hide() {
    const root = document.querySelector(`.${cls.root}`);
    if (!root) return;
    root.classList.remove(cls.open);
    root.classList.add(cls.hidden);
}
