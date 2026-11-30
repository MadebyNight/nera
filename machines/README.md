# machines/

每台机器一个目录，记录本机的项目导航与私有资料。它是**本机状态**，不跨机器通用，换机器重新生成。

```text
machines/<HOSTNAME>/
  index.md        项目表、分支、脏文件数、最近更新（可提交）
  projects/       每个项目的详细导航（可提交）
  local/          私有草稿、备份、未推送工作（不进 Git）
```

初始化：

```bash
npm run init:workspace
```

`local/` 已在 `.gitignore` 中排除；不要把私人资料放进会被提交的目录。
