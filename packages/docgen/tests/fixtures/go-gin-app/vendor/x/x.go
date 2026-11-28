package x

import "github.com/gin-gonic/gin"

func Vendored(router *gin.RouterGroup) {
	router.GET("/vendored", nil)
}
