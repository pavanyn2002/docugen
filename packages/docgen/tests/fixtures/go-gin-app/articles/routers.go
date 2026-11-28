package articles

import "github.com/gin-gonic/gin"

// Same function name as users.Register: the package qualifier decides.
func Register(router *gin.RouterGroup) {
	router.GET("/", List)
	router.GET("/:slug", Retrieve)
	comments := router.Group("/:slug/comments")
	comments.POST("", CommentCreate)
}

func List(c *gin.Context)          {}
func Retrieve(c *gin.Context)      {}
func CommentCreate(c *gin.Context) {}
