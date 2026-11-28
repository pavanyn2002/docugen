package main

import (
	"github.com/gin-gonic/gin"

	"example.com/shop/articles"
	"example.com/shop/users"
)

func main() {
	r := gin.Default()

	r.GET("/health", func(c *gin.Context) {
		c.JSON(200, gin.H{"url": "http://example.com/not//a/comment"})
	})
	// r.GET("/commented-out", health)
	/* r.POST("/also-commented", health) */

	v1 := r.Group("/api")
	users.Register(v1.Group("/users"))
	v1.Use(users.AuthMiddleware(true))
	users.RegisterProfile(v1.Group("/profiles"))
	articles.Register(v1.Group("/articles", articles.RateLimit()))

	admin := v1.Group("/admin")
	admin.Use(AdminOnly)
	admin.DELETE("/users/:id", AuditLog(), deleteUser)
	admin.Handle("PATCH", "/users/:id", patchUser)
	admin.Any("/debug", debug)
	admin.GET(dynamicPath(), debug)
	admin.Static("/assets", "./public")
	admin.GET("/files/*filepath", serveFile)

	r.Run(":8080")
}

func deleteUser(c *gin.Context) {}
func patchUser(c *gin.Context)  {}
func debug(c *gin.Context)      {}
func serveFile(c *gin.Context)  {}
