# Vercel 배포
근태·안드로이드·서버 전용 변경은 메인 웹 배포에서 제외합니다. 웹에서 사용하는 functions/lib 공유 모듈을 추가할 때는 .github/vercel-ignore.sh에도 등록하세요.

웹 변경은 GitHub Actions의 Web publish가 확인합니다. 운영 배포는 web-production 브랜치만 사용하며 데이터·문서 단독 변경은 전송하지 않습니다.
