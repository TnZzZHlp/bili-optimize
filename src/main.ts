import { startBufferTimer } from './buffer'
import { loadSavedSettings, page } from './config'
import { refreshMenu, setDebugMode } from './menu'
import { installNetworkInterceptors } from './network'

loadSavedSettings()

// 在 B 站控制台运行 biliCdnDebug('info' | 'verbose' | 'off') 切换日志。
page.biliCdnDebug = setDebugMode

installNetworkInterceptors(refreshMenu)
refreshMenu()
startBufferTimer()
page.navigation?.addEventListener('currententrychange', refreshMenu)
page.addEventListener?.('popstate', refreshMenu)
