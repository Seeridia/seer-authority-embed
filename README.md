# @seeridia/authority-embed

本仓库保留 [v0.1.0 弹窗 SDK](https://github.com/Seeridia/seer-authority-embed/releases/tag/v0.1.0) 的历史用法。新接入请使用 [SEER 官方 SDK](https://github.com/Seeridia/seer-sdk) 和 [SEER Authority](https://github.com/Seeridia/seer-authority)。

## 迁移到官方 SDK

**旧版 popup 与同页登录不能直接替换。** 旧组件只把按钮挂在原页面，认证在顶层弹窗完成，使用 `seer_popup`、`sendPopupResult` 和宿主的 `verify`。新版 `embedded` 使用独立 HTTPS 来源的 iframe，并通过同源后端确认会话。只改包名或登录模式无法迁移回调协议。

1. 使用 [`@seeridia/authority`](https://github.com/Seeridia/seer-sdk/tree/main/packages/browser) 和匹配的 [`@seeridia/authority-server`](https://github.com/Seeridia/seer-sdk/tree/main/packages/server)，或按[宿主协议](https://github.com/Seeridia/seer-sdk/blob/main/contracts/host.md)实现同源 `/auth` 路由。若仍需要弹窗，可参考 [Blog 的 popup 示例](https://github.com/Seeridia/seer-sdk/tree/main/examples/blog)。
2. 同页登录需要 Authority v0.2.0 和前后端 SDK 0.2.0 或更高版本。登记父页面来源与完整回调地址，应用后端的 `SEER_FRAME_ORIGIN` 只填所选登录框来源。私网应用选私网登录框。
3. 在测试环境核对取消、拒绝和换号。登录完成后，只有 `/auth/session` 返回 `authenticated` 才恢复操作。保留原有的后端准入和业务授权检查。

例如，接好新版后端后，可在含 `<div id="login"></div>` 的页面使用以下代码。

```js
import { mountSignIn } from '@seeridia/authority'
import '@seeridia/authority/style.css'

const login = mountSignIn(document.getElementById('login'), { mode: 'embedded' })
// 页面卸载时调用 login.dispose()
```

[中文同页登录指南](https://authority-docs.seeridia.top/embedded/) · [Embedded sign-in guide](https://authority-docs.seeridia.top/en/embedded/) · [框架示例](https://github.com/Seeridia/seer-sdk/tree/main/examples)

## 旧版 v0.1.0 安装与挂载

使用 GitHub Releases 发布的版本归档，在接入项目执行以下命令。使用 pnpm 时将 `npm install` 换成 `pnpm add`。Node 回调助手也属于此包，请保留生产依赖并提交包管理器的锁文件。

```sh
npm install https://github.com/Seeridia/seer-authority-embed/releases/download/v0.1.0/seeridia-authority-embed-0.1.0.tgz
```

先在站点放一个空容器 `<div id="login"></div>`，在客户端渲染后挂载。示例中的登录路径、会话端点及响应字段由接入方提供。

```ts
import { mountSeerLogin } from "@seeridia/authority-embed";
import "@seeridia/authority-embed/style.css";

const login = mountSeerLogin(document.getElementById("login")!, {
  action: "/auth/login",
  async verify(signal) {
    const response = await fetch("/auth/session", {
      signal, credentials: "same-origin", mode: "same-origin",
      cache: "no-store", redirect: "error",
    });
    return response.ok && (await response.json()).authenticated === true;
  },
  onChange(state) {
    if (state.phase === "signed-in") location.reload();
  },
});
// 卸载组件时调用 login.dispose()
```

需要自定义界面时用 `createSeerLogin(options)`，返回 `start()`、`redirect()`、`cancel()`、`dispose()` 和只读的 `state`。必须在用户点击中同步调用 `start()`。可在宿主容器覆盖 `--seer-primary`、`--seer-on-primary`、`--seer-muted`、`--seer-radius` 和 `--seer-font`。

在 React 的 `useEffect` 中挂载并返回 `() => login.dispose()`。在 Vue 使用 `onMounted` 挂载，使用 `onBeforeUnmount` 释放。原生浏览器可将归档中的 `dist` 整个目录放在同源静态路径下，通过模块脚本导入 `index.js`，另用 `<link rel="stylesheet">` 引入 `style.css`，保留相对路径下的标志文件。

## 状态与恢复

- `waiting` 或 `detached` 时仍在等待回调。浏览器隔离策略可能切断窗口引用，原页面会继续监听。可调用 `cancel()`。用户主动取消和超时都请求后端作废当前事务，默认等待 10 分钟，`timeoutMs` 可取 1000 至 600000。
- `blocked` 时可以用 `redirect()` 通过原有同源表单在当前页继续。弹窗模式要求安全上下文和同源 BroadcastChannel。修改站点 CSP 时需允许预期的表单与授权导航。
- `checking` 表示正在调用 `verify(signal)`。该方法须确认受保护的业务会话，并尊重中止信号。15 秒内明确返回 `true` 才会到达 `signed-in`。网络失败、超时或无法确认时为 `unconfirmed`。
- `review` 只提供用于人工核验的 `reference`。默认组件允许复制编号，剪贴板不可用时选中文本。核验完成需重新登录。
- `cancelled`、`expired`、`denied`、`unavailable` 均不会触发成功事件。`cancel-unconfirmed` 表示无法确认服务端已作废事务，提示关闭授权窗口并核对站点会话。

## 服务端约定

1. 在同源 POST 登录接口先校验入口、Origin 与请求方法。普通表单继续 303 跳转。Node 从 `@seeridia/authority-embed/node` 导入 `readPopupAction` 和 `sendPopupResult`。在服务端解析 `readPopupAction(url.searchParams)`。无参数返回 null，非法或混合参数返回 `{ type: "invalid" }`，应拒绝。
2. `open` 对应 `?seer_popup=<32 个小写十六进制字符>`。把 id 绑定到该浏览器的服务端 OIDC 事务，按原有流程发起登录。保留 state、nonce、PKCE、固定回调和 HttpOnly 浏览器证明。不要把 id 当作凭证或回跳地址。
3. 在回调验证过 state 和浏览器证明、领取该事务后，取出绑定的 id。通过原有身份与业务准入检查后写入 HttpOnly 会话 Cookie，调用 `sendPopupResult(res, id, {status: "signed-in"})`。取消、无权访问、服务不可用分别用 `cancelled`、`denied`、`unavailable`。仅登记时返回 `{status: "review", reference: "核验编号"}`，不给业务会话。编号仅限字母、数字及 `_.:-`，最多 128 个字符。不要向脚本传入令牌、OAuth 参数或账号详情。
4. `cancel` 对应 `?seer_cancel=<id>`。只删除该浏览器持有证明的对应事务，返回 JSON `{"cancelled":true}`。未确认时返回 false。令牌交换期间须在创建会话前再次确认事务仍有效。
5. 回调页用同源 BroadcastChannel 通知初始窗口。通知只触发宿主的 `verify`，每个业务请求仍由后端独立授权。私网、人工核验、二步验证、退出和撤权策略由宿主保留。全页登录不依赖弹窗或 BroadcastChannel。

## 开发与打包

使用 Node.js 24 和 npm。在本仓库根目录执行以下命令。

```sh
npm ci
npx --no-install playwright install chromium
npm run verify
npm pack
```

验证包括类型检查、回调协议和真实浏览器交互测试。归档仅包含运行文件、类型、样式、SEER 标志、包信息与说明。可用 `npm install ./seeridia-authority-embed-0.1.0.tgz` 进行离线接入。SDK 独立构建，无需检出 [SEER Authority](https://github.com/Seeridia/seer-authority) 或配置任何生产凭据。
