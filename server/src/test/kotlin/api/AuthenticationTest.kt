package api

import api.plugins.*
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.DescribeSpec
import io.kotest.matchers.shouldBe
import io.ktor.http.HttpStatusCode
import kotlinx.datetime.Instant

class AuthenticationTest : DescribeSpec({
    val user = User(
        id = "test-user",
        username = "test-user",
        role = UserRole.Banned,
        createdAt = Instant.fromEpochSeconds(0),
    )

    describe("封禁用户权限") {
        it("公共写入返回 403") {
            shouldThrow<HttpException> { user.requireNotBanned() }.status shouldBe HttpStatusCode.Forbidden
        }

        it("不影响其他角色的公共写入权限") {
            UserRole.entries.filter { it != UserRole.Banned }.forEach { role ->
                user.copy(role = role).requireNotBanned()
            }
        }

        it("保留原有角色和注册时长限制") {
            shouldThrow<HttpException> { user.requireNovelAccess() }.status shouldBe HttpStatusCode.Unauthorized
            shouldThrow<HttpException> { user.requireAdmin() }.status shouldBe HttpStatusCode.Unauthorized
            shouldThrow<HttpException> {
                user.copy(role = UserRole.Restricted).requireNovelAccess()
            }.status shouldBe HttpStatusCode.Unauthorized
            shouldThrow<HttpException> {
                user.copy(role = UserRole.Member, createdAt = Instant.DISTANT_FUTURE).requireNovelAccess()
            }.status shouldBe HttpStatusCode.Unauthorized
            user.copy(role = UserRole.Member).requireNovelAccess()
        }
    }
})
