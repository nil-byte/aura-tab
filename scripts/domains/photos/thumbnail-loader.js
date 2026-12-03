import { assetsStore } from '../backgrounds/assets-store.js';

export const PHOTOS_THUMBNAIL_METHODS = {
    _initIntersectionObserver() {
        if (this._thumbIntersectionObserver) {
            this._thumbIntersectionObserver.disconnect();
        }
        const scrollContainer = this._photosBody?.parentElement;
        this._thumbIntersectionObserver = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        const card = entry.target;
                        const img = card.querySelector('.photos-card-img');
                        if (img && img.dataset?.src && img.dataset?.thumbLoaded !== '1') {
                            this._enqueueThumbnail(img);
                        }
                        this._thumbIntersectionObserver?.unobserve(card);
                    }
                }
            },
            {
                root: scrollContainer || null,
                rootMargin: '200px 0px 200px 0px', // Preload images within 200px above/below viewport
                threshold: 0
            }
        );
    },

    _observeCard(card) {
        if (!card || !this._thumbIntersectionObserver) return;
        this._thumbIntersectionObserver.observe(card);
    },

    _enqueueThumbnail(img) {
        if (!img || !(img instanceof HTMLImageElement)) return;
        const src = img.dataset?.src;
        if (!src || img.dataset?.thumbLoaded === '1') return;
        if (img.dataset?.thumbQueued === '1') return;
        const isLocalBlob = src.startsWith('blob:');
        if (!isLocalBlob && this._thumbLoadedCache.has(src)) {
            img.src = src;
            img.dataset.thumbLoaded = '1';
            this._markCardAsLoaded(img);
            return;
        }
        if (isLocalBlob) {
            this._loadLocalBlobDirectly(img, src);
            return;
        }
        img.dataset.thumbQueued = '1';
        this._thumbLoadQueue.push(img);
        this._drainThumbQueue();
    },

    _loadLocalBlobDirectly(img, src) {
        if (!img || !src) return;
        img.onload = () => {
            img.dataset.thumbLoaded = '1';
            this._markCardAsLoaded(img);
            img.onload = null;
            img.onerror = null;
        };
        img.onerror = () => {
            console.warn('[PhotosWindow] Failed to load local blob:', src.slice(0, 50));
            img.onload = null;
            img.onerror = null;
        };
        img.src = src;
    },

    _drainThumbQueue() {
        if (this._thumbLoadPaused) return;
        if (this._thumbInFlight >= this._thumbMaxConcurrency) return;
        const gen = this._thumbLoadGeneration;
        const initialQueueLen = this._thumbLoadQueue.length;
        let deferredNotConnected = 0;
        while (!this._thumbLoadPaused && this._thumbInFlight < this._thumbMaxConcurrency) {
            const img = this._thumbLoadQueue.shift();
            if (!img) return;
            if (img.dataset?.thumbLoaded === '1') continue;
            const src = img.dataset?.src;
            if (!src) continue;
            if (!img.isConnected) {
                this._thumbLoadQueue.push(img);
                deferredNotConnected++;
                if (deferredNotConnected >= Math.max(1, initialQueueLen)) {
                    requestAnimationFrame(() => this._drainThumbQueue());
                    return;
                }
                continue;
            }
            this._thumbInFlight++;
            this._loadThumbnailInto(img, src, gen).finally(() => {
                this._thumbInFlight = Math.max(0, this._thumbInFlight - 1);
                this._drainThumbQueue();
            });
        }
    },

    async _tryApplyCachedFavoriteThumbnail(
        img,
        wallpaperId,
        { markChecking = false, fallbackSrc = '' } = {}
    ) {
        try {
            let cachedBlob = null;
            let thumbnailVersion = 1;
            if (typeof assetsStore.getThumbnailWithMeta === 'function') {
                const meta = await assetsStore.getThumbnailWithMeta(wallpaperId);
                cachedBlob = meta?.blob || null;
                thumbnailVersion = Number(meta?.thumbnailVersion) || 1;
            } else {
                cachedBlob = await assetsStore.getThumbnail(wallpaperId);
            }
            if (!cachedBlob) return false;
            const objectUrl = assetsStore.createObjectUrl(wallpaperId, cachedBlob);
            if (!objectUrl) return false;
            img.src = objectUrl;
            img.dataset.thumbLoaded = '1';
            img.dataset.thumbQueued = '0';
            this._markCardAsLoaded(img);
            if (markChecking) {
                assetsStore.setStatus(wallpaperId, 'checking').catch(() => {});
            } else {
                const targetVersion =
                    typeof assetsStore.getThumbnailVersion === 'function'
                        ? assetsStore.getThumbnailVersion()
                        : 2;
                if (!this._thumbUpgradeAttempted) {
                    this._thumbUpgradeAttempted = new Set();
                }
                if (
                    thumbnailVersion < targetVersion &&
                    !this._thumbUpgradeAttempted.has(wallpaperId)
                ) {
                    this._thumbUpgradeAttempted.add(wallpaperId);
                    this._scheduleCachedThumbnailUpgrade(
                        img,
                        wallpaperId,
                        fallbackSrc,
                        this._thumbLoadGeneration
                    );
                }
            }
            return true;
        } catch {
            return false;
        }
    },

    _scheduleCachedThumbnailUpgrade(img, wallpaperId, fallbackSrc, gen) {
        if (typeof this._requestIdle !== 'function') return;
        this._requestIdle(
            async () => {
                try {
                    if (this._thumbLoadGeneration !== gen || !img.isConnected) return;
                    let upgradedBlob =
                        typeof assetsStore.upgradeThumbnailFromCache === 'function'
                            ? await assetsStore.upgradeThumbnailFromCache(wallpaperId)
                            : null;
                    if (!upgradedBlob && fallbackSrc && /^https?:\/\//.test(fallbackSrc)) {
                        upgradedBlob = await assetsStore.compressToThumbnail(fallbackSrc);
                        if (upgradedBlob) {
                            await assetsStore.saveThumbnail(wallpaperId, upgradedBlob, {
                                provider: 'favorite',
                                sourceUrl: fallbackSrc
                            });
                        }
                    }
                    if (!upgradedBlob || this._thumbLoadGeneration !== gen || !img.isConnected) {
                        return;
                    }
                    const nextUrl = URL.createObjectURL(upgradedBlob);
                    const preloader = new Image();
                    preloader.decoding = 'async';
                    const ready = await new Promise((resolve) => {
                        let settled = false;
                        const settle = (value) => {
                            if (settled) return;
                            settled = true;
                            resolve(value);
                        };
                        preloader.onload = async () => {
                            try {
                                if (typeof preloader.decode === 'function') {
                                    await preloader.decode();
                                }
                            } catch {}
                            settle(true);
                        };
                        preloader.onerror = () => settle(false);
                        preloader.src = nextUrl;
                    });
                    if (!ready || this._thumbLoadGeneration !== gen || !img.isConnected) {
                        URL.revokeObjectURL(nextUrl);
                        return;
                    }
                    img.src = nextUrl;
                    assetsStore.adoptObjectUrl?.(wallpaperId, nextUrl);
                } catch {}
            },
            { timeout: 1500 }
        );
    },

    async _loadThumbnailInto(img, src, gen) {
        if (!img || !src) return;
        if (this._thumbLoadPaused || this._thumbLoadGeneration !== gen) return;
        if (img.dataset?.thumbLoaded === '1') return;
        const card = img.closest('.photos-card');
        const wallpaperId = card?.dataset?.wallpaperId;
        const source = card?.dataset?.source;
        if (
            wallpaperId &&
            source === 'favorite' &&
            !assetsStore.isDegraded() &&
            (await this._tryApplyCachedFavoriteThumbnail(img, wallpaperId, {
                fallbackSrc: src
            }))
        ) {
            return;
        }
        const preloader = new Image();
        preloader.decoding = 'async';
        const loaded = await new Promise((resolve) => {
            let settled = false;
            const settle = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            preloader.onload = async () => {
                try {
                    if (typeof preloader.decode === 'function') {
                        await preloader.decode();
                    }
                } catch {}
                settle(true);
            };
            preloader.onerror = () => settle(false);
            preloader.src = src;
        });
        if (this._thumbLoadPaused || this._thumbLoadGeneration !== gen) return;
        if (!loaded) {
            if (wallpaperId && source === 'favorite' && !assetsStore.isDegraded()) {
                await this._tryApplyCachedFavoriteThumbnail(img, wallpaperId, {
                    markChecking: true
                });
            }
            return;
        }
        img.src = src;
        img.dataset.thumbLoaded = '1';
        img.dataset.thumbQueued = '0';
        const isLocalBlob = src.startsWith('blob:');
        if (!isLocalBlob) {
            if (this._thumbLoadedCache.size > 2000) {
                this._thumbLoadedCache.clear();
            }
            this._thumbLoadedCache.add(src);
        }
        this._markCardAsLoaded(img);
        if (wallpaperId && source === 'favorite' && !isLocalBlob && !assetsStore.isDegraded()) {
            this._cacheThumbnailInBackground(wallpaperId, src);
        }
    },

    _cacheThumbnailInBackground(wallpaperId, imageUrl) {
        this._requestIdle(
            async () => {
                try {
                    if (await assetsStore.hasThumbnail(wallpaperId)) return;
                    const blob = await assetsStore.compressToThumbnail(imageUrl);
                    if (blob) {
                        await assetsStore.saveThumbnail(wallpaperId, blob, {
                            provider: 'favorite',
                            sourceUrl: imageUrl
                        });
                    }
                } catch {}
            },
            { timeout: 2000 }
        );
    },

    _markCardAsLoaded(img) {
        const card = img?.closest('.photos-card');
        if (card) {
            requestAnimationFrame(() => {
                card.classList.add('is-loaded');
            });
        }
    }
};
