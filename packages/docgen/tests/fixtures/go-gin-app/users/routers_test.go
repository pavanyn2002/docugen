package users

import "github.com/gin-gonic/gin"

func testRoutes(router *gin.RouterGroup) {
	router.GET("/from-a-test", Login)
}
