package users

import "github.com/gin-gonic/gin"

func Register(router *gin.RouterGroup) {
	router.POST("", Registration)
	router.POST("/", Registration)
	router.POST("/login", Login)
}

func RegisterProfile(router *gin.RouterGroup) {
	router.GET("/:username", ProfileRetrieve)
}

// Never called from anywhere: its mount point cannot be known.
func RegisterOrphans(router *gin.RouterGroup) {
	router.GET("/orphan", Login)
}

func Registration(c *gin.Context)    {}
func Login(c *gin.Context)           {}
func ProfileRetrieve(c *gin.Context) {}
