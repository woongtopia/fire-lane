"""현재 접수 가능한 사진 분석 설정. 과거 설정 행과 결과는 이력으로 보존한다."""

CONFIG_ID = "cfg-segformer-b2-corridor-v1"
DACUP_CONFIG_ID = "cfg-segformer-b2-dacup-corridor-v1"
# #436: 새 분석은 SegFormer만 받는다. DaCUP ID·저장 결과는 과거 조회를 위해 보존한다.
ACTIVE_CONFIG_IDS = (CONFIG_ID,)

B2_MODEL_ID = "nvidia/segformer-b2-finetuned-cityscapes-1024-1024"
B2_MODEL_REVISION = "0c7deb3b8c00f93d13c5e2d69763810e2114df0d"
B2_WEIGHTS_SHA256 = "9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550"


def is_b2_preview(preview: object) -> bool:
    """Validate new inference identity independently of the selected worker directory."""
    if not isinstance(preview, dict) or preview.get("schema") != "firelane.segmentation-preview.v1":
        return False
    return is_b2_model(preview.get("model"))


def is_b2_model(model: object) -> bool:
    """Check the pinned inference identity shared by readiness and analysis."""
    return isinstance(model, dict) and (
        model.get("id"), model.get("revision"), model.get("weights_sha256")
    ) == (B2_MODEL_ID, B2_MODEL_REVISION, B2_WEIGHTS_SHA256)
