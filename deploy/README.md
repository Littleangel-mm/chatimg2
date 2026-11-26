# deploy-cli

目标已按服务器只读检查配置：159.75.154.230，root:22，后端 Compose `/web--backup/img2/compose.yml` 的 app 服务，前端 `/opt/1panel/apps/openresty/openresty/www/sites/chatimg2.cn/index`。

首次安装依赖：`python -m pip install -r deploy/requirements.txt`。需要 JDK 17+（配置 JAVA_HOME）、Node.js 版本满足 frontend 的 Vite 要求、npm、Python。SSH 主机必须预先记录在 `~/.ssh/known_hosts`；未知或变更的主机密钥拒绝连接，不自动接受。

- 双击根目录 `deploy-cli.bat`：本地 Maven clean verify 和 npm ci/build，通过后上传 JAR + dist，再更新服务器。
- `deploy-cli.bat --check`：只检查 SSH 和服务器目录，不上传、不更新。
- `deploy-cli.bat --build-only`：只在本地构建验证。

优先使用 SSH agent/默认密钥；无可用认证时通过隐藏输入提示密码，不保存密码。不要把密码放入 config.json。

部署沿用服务器的 Dockerfile、compose.yml、.env、卷挂载，保留数据库、img、video-media，不执行 down、卷删除或数据库清理。只有 app 服务更新，其他容器不动。每次留存旧镜像、JAR 和前端备份，部署锁阻止并发，上传包 SHA256 校验，后端就绪后替换前端并检查实际 HTTPS 站点。前端目录切换有短暂间隙；后端单实例更新会短暂不可用。

失败时尝试恢复旧应用镜像/JAR/前端；数据库迁移不自动撤销，因此上线前仍应确保数据库备份和迁移的向后兼容性。备份不自动删除，以免误删回退版本，后续按磁盘空间人工清理。首次构建/部署可能较慢，保持窗口打开。脚本不会自动部署第二个网站。

如果面板生成的 `.env` 使用 `;` 开头的旧式注释，远端脚本只把行首分号转换为 Compose 认可的 `#` 注释，并在 release 目录旁保留 `.env.before-compose-*` 备份；不会打印或修改变量值。

服务器路径或域名变更时需同步修改远端脚本。脚本部署当前检出分支的代码；发布版本请以运行时的 Git 分支为准。

脚本会验证 JAVA_HOME 并自动查找 PATH、常见安装目录中的 JDK 17–21；只对脚本子进程生效。可在 config.json 添加 java_home 字段指定 JDK 根目录（不要指向 bin 或 java.exe）。当前服务器使用 Java 21，构建也限制在 JDK 17–21。

自动认证：密钥不可用时，依次读取 DEPLOY_SSH_PASSWORD 环境变量、本机 deploy/credentials.local.json 的 password 字段，均未配置才提示输入。本地凭据文件已加入 .gitignore，不上传；它是明文文件，请勿分享或提交。
