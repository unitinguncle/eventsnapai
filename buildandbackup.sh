# 1. Define your Docker Hub username
DOCKER_USER="unitinguncle"
REPO="my-orchestration-api"

# 2. Generate a unique tag based on the current date and time
TAG="image-$(date +%Y%m%d-%H%M%S)"

# 3. Build the image locally
# This creates two tags: one for Portainer to run locally (:latest)
# and one unique tag for your Docker Hub backup.
docker build --no-cache \
  -t $REPO:latest \
  -t $DOCKER_USER/$REPO:$TAG \
  -t $DOCKER_USER/$REPO:latest .

# 4. Push the unique tag and latest tag to Docker Hub as a backup
docker push $DOCKER_USER/$REPO:$TAG
docker push $DOCKER_USER/$REPO:latest
