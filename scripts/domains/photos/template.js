import { t } from '../../platform/i18n.js';
import { ICONS } from './icons.js';

export const REMOTE_PROVIDER_CATEGORIES = ['unsplash', 'pixabay', 'pexels', 'bing'];
export const REMOTE_PROVIDER_CATEGORY_SET = new Set(REMOTE_PROVIDER_CATEGORIES);

/** @type {Record<string, { icon: string, label: string, i18nKey?: string }>} */
const REMOTE_PROVIDER_META = {
    unsplash: { icon: 'camera', label: 'Unsplash' },
    pixabay: { icon: 'image', label: 'Pixabay' },
    pexels: { icon: 'pexels', label: 'Pexels' },
    bing: { icon: 'bing', label: 'Bing', i18nKey: 'photosBing' }
};

/** @returns {Record<string, number>} */
export function createRemoteProviderCounts() {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const provider of REMOTE_PROVIDER_CATEGORIES) {
        counts[provider] = 0;
    }
    return counts;
}

function renderRemoteProviderMenuItemsHtml() {
    return REMOTE_PROVIDER_CATEGORIES.map((provider) => {
        const meta = REMOTE_PROVIDER_META[provider];
        const labelAttrs = meta?.i18nKey ? ` data-i18n="${meta.i18nKey}"` : '';
        const iconKey = /** @type {keyof typeof ICONS} */ (meta?.icon || 'image');
        const icon = ICONS[iconKey] || ICONS.image;
        const iconClass = ` mac-menu-item-icon--${provider}`;
        return `
                    <button class="mac-menu-item" data-category="${provider}" role="tab" aria-selected="false">
                        <span class="mac-menu-item-icon${iconClass}" aria-hidden="true">${icon}</span>
                        <span class="mac-menu-item-label"${labelAttrs}>${meta?.label || provider}</span>
                        <span class="mac-menu-item-count" id="count-${provider}"></span>
                    </button>`;
    }).join('');
}

/**
 * @param {string} category
 * @returns {{ i18nKey: string | null, title: string }}
 */
export function getCategoryTitleMeta(category) {
    /** @type {Record<string, string>} */
    const i18nMap = {
        all: 'photosAll',
        favorites: 'photosFavorites',
        local: 'photosLocal',
        bing: 'photosBing'
    };
    /** @type {Record<string, string>} */
    const titleMap = {
        all: t('photosAll'),
        favorites: t('photosFavorites'),
        local: t('photosLocal'),
        unsplash: 'Unsplash',
        pixabay: 'Pixabay',
        pexels: 'Pexels',
        bing: t('photosBing')
    };
    return {
        i18nKey: i18nMap[category] || null,
        title: titleMap[category] || category
    };
}

/** @param {string} category */
export function getEmptyStateIcon(category) {
    switch (category) {
        case 'unsplash':
            return ICONS.camera;
        case 'pixabay':
            return ICONS.image;
        case 'pexels':
            return ICONS.pexels;
        case 'bing':
            return ICONS.bing;
        case 'favorites':
            return ICONS.heart;
        case 'local':
            return ICONS.cloud;
        case 'all':
        default:
            return ICONS.grid;
    }
}

export function renderPhotosWindowShell() {
    const remoteProviderMenuHtml = renderRemoteProviderMenuItemsHtml();
    return `
            <!-- Title Bar (Absolute Position, Over Sidebar) -->
            <div class="mac-titlebar photos-titlebar" id="photosTitlebar">
                <div class="mac-window-controls">
                    <button type="button" class="mac-window-btn mac-window-btn--close" id="photosClose" data-i18n="ariaClose" data-i18n-attr="aria-label" aria-label="Close"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--minimize" id="photosMinimize" data-i18n="ariaMinimize" data-i18n-attr="aria-label" aria-label="Minimize"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--expand" id="photosExpand" data-i18n="ariaExpand" data-i18n-attr="aria-label" aria-label="Expand"></button>
                </div>
            </div>
            <div class="photos-style-placeholder" aria-hidden="true"></div>
            <!-- Sidebar -->
            <div class="mac-sidebar photos-sidebar">
                <nav class="mac-sidebar-menu photos-sidebar-menu" id="photosMenu" role="tablist">
                    <div class="mac-sidebar-section-label" data-i18n="photosSidebarLibrary">Library</div>
                    <button class="mac-menu-item active" data-category="all" role="tab" aria-selected="true">
                        <span class="mac-menu-item-icon mac-menu-item-icon--all" aria-hidden="true">${ICONS.grid}</span>
                        <span class="mac-menu-item-label" data-i18n="photosAll">All</span>
                        <span class="mac-menu-item-count" id="count-all"></span>
                    </button>
                    <button class="mac-menu-item" data-category="favorites" role="tab" aria-selected="false">
                        <span class="mac-menu-item-icon mac-menu-item-icon--favorites" aria-hidden="true">${ICONS.heartFillSmall}</span>
                        <span class="mac-menu-item-label" data-i18n="photosFavorites">Favorites</span>
                        <span class="mac-menu-item-count" id="count-favorites"></span>
                    </button>
                    <button class="mac-menu-item" data-category="local" role="tab" aria-selected="false">
                        <span class="mac-menu-item-icon mac-menu-item-icon--local" aria-hidden="true">${ICONS.cloud}</span>
                        <span class="mac-menu-item-label" data-i18n="photosLocal">Local</span>
                        <span class="mac-menu-item-count" id="count-local"></span>
                    </button>
                    <div class="mac-sidebar-section-label" data-i18n="photosSidebarSources">Sources</div>
                    ${remoteProviderMenuHtml}
                </nav>
                <div class="photos-storage-stats" id="photosStorageStats">
                    <div class="photos-storage-meta">
                        <span class="photos-storage-icon" aria-hidden="true">${ICONS.storage}</span>
                        <span class="photos-storage-title" data-i18n="photosStorageCache">Cache</span>
                        <span class="photos-storage-used" id="photosStorageUsed">0 MB</span>
                    </div>
                    <button type="button" class="photos-storage-clear" id="photosStorageClear" data-i18n="photosStorageClear" data-i18n-attr="title" title="Clear Cache" aria-label="Clear Cache">
                        ${ICONS.trash}
                    </button>
                </div>
            </div>
            <!-- Content Area -->
            <div class="mac-content photos-content">
                <div class="mac-content-header photos-content-header">
                    <h1 class="mac-content-title photos-content-title" id="photosTitle" data-i18n="photosAll">All</h1>
                    <!-- Header actions -->
                    <div class="photos-header-actions" id="photosHeaderActions">
                        <div class="photos-density-control">
                            <span class="photos-density-icon" aria-hidden="true">${ICONS.gridSmall}</span>
                            <input type="range" class="photos-density-slider" id="photosDensitySlider" min="140" max="280" step="20" value="196" data-i18n="photosDensityAria" data-i18n-attr="aria-label" aria-label="Thumbnail size">
                            <span class="photos-density-icon" aria-hidden="true">${ICONS.gridLarge}</span>
                        </div>
                        <button type="button" class="photos-header-btn" id="photosUploadBtn" style="display:none" data-i18n="photosUploadBtn" data-i18n-attr="title" title="Upload Images">
                            ${ICONS.cloudOutline}
                            <span class="photos-header-btn-label" data-i18n="photosUploadBtn">Upload Images</span>
                        </button>
                        <input type="file" id="photosUploadInput" accept="image/*" multiple style="display:none" />
                    </div>
                </div>
                <div class="mac-content-body photos-content-body">
                    <div class="photos-gallery" id="photosBody">
                        <!-- Dynamic content filled by _renderCategory -->
                    </div>
                </div>
            </div>
            <!-- Immersive Image Viewer -->
            <div class="photos-immersive-viewer" id="photosImmersiveViewer" tabindex="-1" inert>
                <div class="immersive-backdrop" id="immersiveBackdrop"></div>
                <!-- Loading Indicator -->
                <div class="immersive-loading" id="immersiveLoading" style="display: none;">
                    <div class="immersive-loading-spinner"></div>
                </div>
                <!-- Topbar (< Back glass pill + draggable strip) -->
                <div class="immersive-topbar" id="immersiveTopbar">
                    <button type="button" class="immersive-back-btn" id="immersiveClose" data-i18n="photosBack" data-i18n-attr="aria-label" aria-label="Back">
                        ${ICONS.chevronLeft}
                        <span data-i18n="photosBack">Back</span>
                    </button>
                    <span class="immersive-topbar-meta" id="immersiveTopbarMeta"></span>
                </div>
                <!-- Image Container -->
                <div class="immersive-image-container">
                    <img class="immersive-image" id="immersiveImage" src="" alt="Preview" />
                    <div class="immersive-error" id="immersiveError" style="display:none">
                        <div class="immersive-error-title" id="immersiveErrorText" data-i18n="downloadFailed">Preview failed</div>
                        <button type="button" class="immersive-error-btn" id="immersiveRetry" data-i18n="photosRetry">Retry</button>
                    </div>
                </div>
                <!-- Floating Liquid Glass Toolbar -->
                <div class="immersive-toolbar" id="immersiveToolbar">
                    <!-- Left: Info + Favorite -->
                    <div class="immersive-toolbar-group immersive-toolbar-left">
                        <button type="button" class="immersive-action" id="immersiveInfo" title="${t('photosDetailInfo')}">
                            ${ICONS.info}
                        </button>
                        <button type="button" class="immersive-action" id="immersiveFavorite" title="${t('ariaFavorite')}">
                            ${ICONS.heart}
                        </button>
                    </div>
                    <div class="immersive-toolbar-divider" aria-hidden="true"></div>
                    <!-- Center: Navigation + Count -->
                    <div class="immersive-toolbar-group immersive-toolbar-center">
                        <button type="button" class="immersive-nav" id="immersiveToolbarPrev" title="${t('photosPrev')}">
                            ${ICONS.chevronLeft}
                        </button>
                        <span class="immersive-counter" id="immersiveCounter">1 / 1</span>
                        <button type="button" class="immersive-nav" id="immersiveToolbarNext" title="${t('photosNext')}">
                            ${ICONS.chevronRight}
                        </button>
                    </div>
                    <div class="immersive-toolbar-divider" aria-hidden="true"></div>
                    <!-- Right: Apply Wallpaper + Download -->
                    <div class="immersive-toolbar-group immersive-toolbar-right">
                        <button type="button" class="immersive-action immersive-action--primary" id="immersiveApply" title="${t('photosDetailApply')}">
                            ${ICONS.apply}
                        </button>
                        <button type="button" class="immersive-action" id="immersiveDownload" title="${t('photosDetailDownload')}">
                            ${ICONS.download}
                        </button>
                    </div>
                </div>
                <!-- Info Panel (Popup on Info Button Click) -->
                <div class="immersive-info-panel" id="immersiveInfoPanel">
                    <!-- Dynamically filled by _renderInfoPanel -->
                </div>
            </div>
            <!-- Resize Handle -->
            <div class="photos-resize-handle photos-resize-handle--e" data-resize="e"></div>
            <div class="photos-resize-handle photos-resize-handle--s" data-resize="s"></div>
            <div class="photos-resize-handle photos-resize-handle--se" data-resize="se"></div>
        `;
}
