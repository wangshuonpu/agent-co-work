---
name: artifact-revision
description: 把群聊里的产物修改意见转成原任务步骤的返工。
---

- 区分文档讨论和修改请求。成员明确要求修改、重写或提交新版时，参考本轮和前文。若待审产物唯一且与请求相符，直接采用。目标不明时才询问。
- 使用 reviewableArtifacts 中的 stepId、attempt 和 artifactVersion。仅当 canRequestChanges 为 true 时，返回 revise_artifact 动作，将成员的要求和已确认的修改范围写入 feedback。
- 公开回复只简述准备修改的内容。完整新版由原步骤执行并写入同一份产物，等候重新审核。不要在群聊里用版本号宣称已交付新版，也不要用聊天回复批准产物或启动下游步骤。
