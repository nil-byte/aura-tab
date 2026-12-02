import { IS_SAFARI } from '../../platform/target.js';
import { CHROME_PERSISTENCE } from './store-persistence-chrome.js';
import { SAFARI_PERSISTENCE } from './store-persistence-safari.js';

export const STORE_PERSISTENCE = IS_SAFARI ? SAFARI_PERSISTENCE : CHROME_PERSISTENCE;
