package articles

import (
	"example.com/shop/users"
	"gorm.io/gorm"
)

type ArticleModel struct {
	gorm.Model
	Slug     string `gorm:"uniqueIndex"`
	Title    string
	Author   users.UserModel
	AuthorID uint
	Tags     []TagModel     `gorm:"many2many:article_tags;"`
	Comments []CommentModel `gorm:"ForeignKey:ArticleID"`
}

type TagModel struct {
	gorm.Model
	Tag string `gorm:"uniqueIndex"`
}

type CommentModel struct {
	gorm.Model
	Article   ArticleModel
	ArticleID uint
	Body      string `gorm:"size:2048;default:''"`
}

type Category struct {
	gorm.Model
	Name string
}
