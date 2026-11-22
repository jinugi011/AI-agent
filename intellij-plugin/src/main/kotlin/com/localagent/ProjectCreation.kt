package com.localagent

object ProjectCreation {
    val types = linkedMapOf(
        "React 웹" to listOf("TypeScript", "JavaScript"), "Node.js 서버" to listOf("TypeScript", "JavaScript"),
        "FastAPI 서버" to listOf("Python"), "Spring Boot 서버" to listOf("Java", "Kotlin"),
        "Flutter 앱" to listOf("Dart"), "Go 서버" to listOf("Go"), "Rust 앱" to listOf("Rust"),
    )

    fun prompt(name: String, type: String, language: String, plan: String, child: Boolean): String {
        require(Regex("[a-zA-Z][a-zA-Z0-9_-]{0,63}").matches(name)) { "프로젝트 이름은 영문자로 시작하는 1~64자의 영문·숫자·-·_로 입력하세요." }
        require(language in (types[type] ?: emptyList())) { "프로젝트 유형에 맞는 언어를 선택하세요." }
        require(plan.isNotBlank() && plan.length <= 12000) { "기획을 1~12,000자로 입력하세요." }
        return """[새 프로젝트 생성]
프로젝트 이름: $name
프로젝트 유형: $type
사용 언어: $language
대상: ${if (child) "현재 작업 폴더 아래 $name/" else "현재 열린 작업 폴더 자체"}

기획:
${plan.trim()}

LIST로 대상 폴더가 비었는지 먼저 확인하고 기존 코드는 덮어쓰지 마세요. 선택한 유형과 언어로 실행 가능한 프로젝트·요구 기능·README를 실제 생성하세요. 필요한 설치는 이유와 명령을 설명하고 승인받으세요. 구현 후 테스트/빌드로 검증하고 실행 방법과 남은 항목을 알려주세요."""
    }
}
