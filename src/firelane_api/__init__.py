"""firelane_api — 신규 공통 HTTP API(/api/v1)의 공통 실행 기반.

담당 경계(MASTER §8, outputs/05 §2.2): 이 패키지의 공통 모듈은 김재웅이 맡는다.
사진·분석(이가연), 경로·사람 검토(우지혜)의 기능 API와 기능 표는 각 담당자가
features/ 아래 자기 모듈에서 구현하고 공통 모듈을 재사용한다.

모듈
    app.py         create_app(). 요청 번호·공통 오류·라우터 연결
    routing.py     api_router()·ApiRoute. 기능 라우터가 쓰는 공통 라우트 규칙
    errors.py      ApiError와 공통 오류 응답 {"error": {code, message, fields, request_id}}
    validation.py  요청 본문 규칙(RequestModel·FiniteFloat·UtcDateTime·ClientRunId)
    auth.py        인증 주체·역할·데이터셋·worker 작업 소유권 검사
    idempotency.py 업무 저장과 중복 요청 결과를 같은 DB 트랜잭션으로 처리
    storage.py     비공개 파일 저장: 서버 객체 키·업로드 검사·장부·보상 처리·권한 있는 전달
    s3.py          storage의 S3 어댑터(boto3). 자격증명은 AWS 프로필·IAM 역할로만 받는다
    testing.py     시험 전용 가짜 객체 저장소(실제 S3 검증 아님)
    health.py      API·DB·저장소·작업자·모델의 준비 상태
    audit.py       기계가 읽는 감사 사건 한 줄(key=value)
    __main__.py    인증 설정을 요구하는 로컬 실행 명령
    features/      기능 라우터 등록 자리

파트 간 공통 이름(헤더·역할·데이터셋·오류 코드)의 정본은 src/contracts/api_v1.py다.

IN    HTTP 요청
OUT   HTTP 응답, 감사 로그(firelane_api.audit)
PARAM 없음
"""
