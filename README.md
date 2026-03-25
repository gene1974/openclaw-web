启动方式：
  node ~/.openclaw/web/server.js
  然后打开浏览器访问 https://0.0.0.0:28790

登录密码：
  - 默认登录密码就是 `~/.openclaw/web/.access-token` 文件里的内容
  - 查看命令：`cat ~/.openclaw/web/.access-token`
  - 如果设置了环境变量 `WEB_ACCESS_TOKEN`，则会优先使用环境变量的值

重启服务：
  - 当前任务运行在 `tmux attach -t web`
  - 如果当前服务正在运行，先执行：`lsof -ti:28790 | xargs -r kill -9`
  - 然后重新启动：`node ~/.openclaw/web/server.js`
  - 如果想放到后台运行，可以用：`nohup node ~/.openclaw/web/server.js > ~/.openclaw/web/server.log 2>&1 &`
  - 默认不会打印每次 Web Push 成功日志；如果要打开，使用：`WEB_VERBOSE_PUSH=1 node ~/.openclaw/web/server.js`

主要特性：
  - 深色主题，简洁现代的气泡聊天 UI
  - 中文界面，Enter 发送、Shift+Enter 换行
  - 打字中动画（三点弹跳）
  - 每条 bot 回复下方显示模型名称和响应时长
  - 顶部状态指示灯（绿色=网关在线）
  - 自适应 textarea 高度
  - 无需安装任何 npm 包，纯 Node.js 内置模块
  - 自动通知：监听 OpenClaw 其他会话（默认 Feishu 私聊）的新回复，实时推送到“自动通知”会话
